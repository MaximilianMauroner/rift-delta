//! `rift_ml.world_model.runtime.Runtime` (c2-v0.2): the multi-head C2 ONNX graphs, the
//! LightGBM residual head over rows and Transformer heads, and the calibrator. Every entry
//! point rebuilds the DERIVED columns with `derive()` first, as Python does.

use std::path::Path;

use anyhow::{Context, Result, anyhow, bail};
use serde::Deserialize;
use serde_json::Value;

use crate::encode::{self, F, FIELDS, HEADS, OUTPUTS, RolePrior, derive, swap_rows, tree_features};
use crate::error::{ApiResult, internal};
use crate::lgb::Booster;
use crate::onnx::{Onnx, TensorView};

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct Blend {
    pub neural: f64,
    pub tree: f64,
}

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct PregameCalibrator {
    pub intercept: f64,
    pub slope: f64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Calibrator {
    pub bounds: Vec<f64>,
    pub intercept: Vec<f64>,
    pub slope: Vec<f64>,
    #[serde(default)]
    pub blend: Option<Blend>,
    #[serde(default)]
    pub pregame_blend: Option<Blend>,
    #[serde(default)]
    pub pregame: Option<PregameCalibrator>,
}

#[derive(Deserialize)]
struct Metadata {
    #[serde(default)]
    entities: Value,
    #[serde(default)]
    fields: Option<Vec<String>>,
    #[serde(default)]
    outputs: Option<Vec<String>>,
    #[serde(default)]
    role_prior: RolePrior,
}

pub struct Runtime {
    pub neural: Onnx,
    pub branches: Option<Onnx>,
    pub trees: Booster,
    pub calibrator: Calibrator,
    pub role_prior: RolePrior,
    pub entities: Value,
}

pub fn expit(x: f64) -> f64 {
    if x >= 0.0 {
        1.0 / (1.0 + (-x).exp())
    } else {
        let e = x.exp();
        e / (1.0 + e)
    }
}

impl Runtime {
    pub fn load(root: &Path) -> Result<Self> {
        crate::manifest::verify(root, Some("c2_world"))?;
        Self::load_verified(root)
    }

    pub(crate) fn load_verified(root: &Path) -> Result<Self> {
        let branches_path = root.join("branches.onnx");
        let has_branches = branches_path.exists();
        let (neural, trees, branches, calibrator, metadata) = std::thread::scope(|scope| {
            let neural_h = scope.spawn(|| Onnx::load(&root.join("c2_world.onnx")));
            let trees_h = scope.spawn(|| Booster::load(&root.join("c2_trees.lgb")));
            let branches_h = has_branches.then(|| scope.spawn(|| Onnx::load(&branches_path)));
            let meta_res = (|| -> Result<(Calibrator, Metadata)> {
                let calibrator: Calibrator =
                    serde_json::from_slice(&std::fs::read(root.join("calibrator.json"))?)
                        .context("calibrator.json")?;
                if calibrator.bounds.len() != 2
                    || calibrator.intercept.len() != 2
                    || calibrator.slope.len() != 4
                {
                    bail!("Invalid calibrator");
                }
                let file =
                    std::io::BufReader::new(std::fs::File::open(root.join("metadata.json"))?);
                let metadata: Metadata = serde_json::from_reader(file).context("metadata.json")?;
                // `metadata.get("fields") != FIELDS or metadata.get("outputs") != list(OUTPUTS)`:
                // v0.1 checkpoints lack both and must be retrained.
                let same = |v: &Option<Vec<String>>, want: &[&str]| {
                    v.as_ref()
                        .is_some_and(|v| v.iter().map(String::as_str).eq(want.iter().copied()))
                };
                if !same(&metadata.fields, &FIELDS) || !same(&metadata.outputs, &OUTPUTS) {
                    bail!("C2 artifact layout differs from c2-v0.2; retrain c2_world");
                }
                if let Some(b) = calibrator.blend
                    && !(b.neural.is_finite() && b.tree.is_finite())
                {
                    bail!("Invalid C2 blend");
                }
                if let Some(b) = calibrator.pregame_blend
                    && !(b.neural.is_finite() && b.tree.is_finite())
                {
                    bail!("Invalid C2 pregame_blend");
                }
                if let Some(pg) = calibrator.pregame
                    && !(pg.intercept.is_finite() && pg.slope.is_finite())
                {
                    bail!("Invalid C2 pregame calibrator");
                }
                Ok((calibrator, metadata))
            })();
            let neural = neural_h
                .join()
                .map_err(|_| anyhow!("c2_world load panicked"))??;
            let trees = trees_h
                .join()
                .map_err(|_| anyhow!("c2_trees load panicked"))??;
            let branches = match branches_h {
                Some(h) => Some(h.join().map_err(|_| anyhow!("branches load panicked"))??),
                None => None,
            };
            let (calibrator, metadata) = meta_res?;
            Ok::<_, anyhow::Error>((neural, trees, branches, calibrator, metadata))
        })?;
        let expected_width = if calibrator.blend.is_some() {
            encode::TREE_WIDTH_BASE
        } else {
            encode::TREE_WIDTH
        };
        if trees.num_features != expected_width {
            bail!(
                "C2 trees expect {} features, layout has {}",
                trees.num_features,
                expected_width
            );
        }
        Ok(Runtime {
            neural,
            branches,
            trees,
            calibrator,
            role_prior: metadata.role_prior,
            entities: metadata.entities,
        })
    }

    /// `basis(minute, bounds)` evaluated in float32 like NumPy, combined with the calibrator.
    fn calibrate(&self, minute: f32, in_game: f32, neutral: f64, blue: bool) -> f64 {
        let cal = &self.calibrator;
        if in_game <= 0.5
            && let Some(pg) = cal.pregame
        {
            return expit(if blue { pg.intercept } else { -pg.intercept } + pg.slope * neutral);
        }
        // np.clip with a weak Python float bound casts the bound to float32.
        let clip = |limit: f64| -> f32 { minute.max(0.0).min(limit as f32) };
        let side = (clip(cal.bounds[0]) - 15.0) / 10.0;
        let slope = (clip(cal.bounds[1]) - 15.0) / 10.0;
        let powers = [
            1.0f32,
            slope,
            slope * slope,
            (f64::from(slope).powi(3)) as f32,
        ];
        let intercept = cal.intercept[0] + f64::from(side) * cal.intercept[1];
        let gain: f64 = powers
            .iter()
            .zip(&cal.slope)
            .map(|(p, w)| f64::from(*p) * w)
            .sum();
        expit(if blue { intercept } else { -intercept } + gain * neutral)
    }

    /// Combined neural + LightGBM logit per view: blended independent trees when `blend` is
    /// present, or legacy residual (`win_head + trees(rows + heads)`).
    fn residual(&self, pair: &[f32], heads: &[f32]) -> Vec<f64> {
        let (feats, width, live_blend) = match self.calibrator.blend {
            Some(b) => (tree_features(pair, None), encode::TREE_WIDTH_BASE, b),
            None => (
                tree_features(pair, Some(heads)),
                encode::TREE_WIDTH,
                Blend {
                    neural: 1.0,
                    tree: 1.0,
                },
            ),
        };
        let pregame_blend = self.calibrator.pregame_blend.unwrap_or(live_blend);
        let trees = self.trees.raw_rows_f32(&feats, width);
        let stride = 10 * F;
        heads
            .chunks_exact(HEADS)
            .zip(trees)
            .enumerate()
            .map(|(r, (h, t))| {
                let b = if pair[r * stride + 1] > 0.5 {
                    live_blend
                } else {
                    pregame_blend
                };
                b.neural * f64::from(h[0]) + b.tree * t
            })
            .collect()
    }

    fn check_heads(out: &[f32], rows: usize) -> ApiResult<()> {
        if out.len() != rows * HEADS {
            return Err(internal(format!(
                "C2 graph returned {} values for {rows} rows of {HEADS} heads",
                out.len()
            )));
        }
        Ok(())
    }

    /// `outputs(x)`: every head for `x` of shape `(b, t, 10, F)`.
    fn outputs(&self, x: &[f32], b: usize, t: usize) -> ApiResult<Vec<f32>> {
        let shape = [b, t, 10, F];
        let (_, out) = self
            .neural
            .run_f32_view(vec![("players", TensorView::F32(&shape, x))])
            .map_err(|e| internal(format!("c2_world: {e:#}")))?;
        Self::check_heads(&out, b * t)?;
        Ok(out)
    }

    /// `probability(x)` for one sequence of `t` rows: `neutral(x)` derives and averages both
    /// side views; the basis reads the raw minute column.
    pub fn probability(&self, x: &[f32], t: usize, blue: bool) -> ApiResult<Vec<f64>> {
        let mut pair = Vec::with_capacity(x.len() * 2);
        pair.extend_from_slice(x);
        derive(&mut pair);
        let swapped = swap_rows(&pair);
        pair.extend(swapped);
        let heads = self.outputs(&pair, 2, t)?;
        let z = self.residual(&pair, &heads);
        Ok((0..t)
            .map(|i| {
                self.calibrate(
                    x[i * 10 * F],
                    x[i * 10 * F + 1],
                    (z[i] - z[t + i]) / 2.0,
                    blue,
                )
            })
            .collect())
    }

    /// `branch_probabilities(base, states, prefixes)`.
    pub fn branch_probabilities(
        &self,
        base: &[f32],
        states: &[f32],
        prefixes: &[usize],
    ) -> ApiResult<Vec<f64>> {
        let branches = self
            .branches
            .as_ref()
            .ok_or_else(|| crate::error::invalid("Review requires a C2 branch graph"))?;
        let stride = 10 * F;
        let nb = base.len() / stride;
        let n = nb + states.len() / stride;
        let mut mask = vec![false; n * n];
        for i in 0..n {
            mask[i * n + i] = true;
        }
        for i in 0..nb {
            for j in 0..=i {
                mask[i * n + j] = true;
            }
        }
        for (k, &prefix) in prefixes.iter().enumerate() {
            let i = nb + k;
            for j in 0..nb.min(prefix) {
                mask[i * n + j] = true;
            }
        }
        let mut pair = Vec::with_capacity(2 * n * stride);
        pair.extend_from_slice(base);
        pair.extend_from_slice(states);
        derive(&mut pair);
        let swapped = swap_rows(&pair);
        pair.extend(swapped);
        let p_shape = [2, n, 10, F];
        let m_shape = [n, n];
        let (_, heads) = branches
            .run_f32_view(vec![
                ("players", TensorView::F32(&p_shape, &pair)),
                ("mask", TensorView::Bool(&m_shape, &mask)),
            ])
            .map_err(|e| internal(format!("branches: {e:#}")))?;
        Self::check_heads(&heads, 2 * n)?;
        let z = self.residual(&pair, &heads);
        Ok((0..n)
            .map(|i| {
                self.calibrate(
                    pair[i * stride],
                    pair[i * stride + 1],
                    (z[i] - z[n + i]) / 2.0,
                    true,
                )
            })
            .collect())
    }

    /// Full right-padded sequences through the causal graph. When only the final
    /// scores are consumed, keep the same neural inputs and gather just those
    /// rows (both side views) for the independent LightGBM and calibration pass.
    fn path_scores(&self, paths: &[(Vec<f32>, usize)], terminal: bool) -> ApiResult<Vec<Vec<f64>>> {
        let stride = 10 * F;
        let p = paths.len();
        let t = paths
            .iter()
            .map(|(_, len)| *len)
            .max()
            .ok_or_else(|| internal("no paths"))?;
        let half_elems = p * t * stride;
        let mut x = vec![0f32; 2 * half_elems];
        for (k, (path, len)) in paths.iter().enumerate() {
            x[k * t * stride..k * t * stride + len * stride].copy_from_slice(&path[..len * stride]);
        }
        derive(&mut x[..half_elems]);
        let swapped = swap_rows(&x[..half_elems]);
        x[half_elems..].copy_from_slice(&swapped);
        let (pair, heads, steps) = if terminal {
            let mut last = Vec::with_capacity(2 * p * stride);
            let mut offsets = Vec::with_capacity(2 * p);
            for side in [0, p] {
                for (k, (_, len)) in paths.iter().enumerate() {
                    if *len == 0 {
                        return Err(internal("empty trajectory"));
                    }
                    let r = (side + k) * t + len - 1;
                    last.extend_from_slice(&x[r * stride..(r + 1) * stride]);
                    offsets.push(r);
                }
            }
            let heads = self.outputs(&x, 2 * p, t)?;
            let mut selected = Vec::with_capacity(2 * p * HEADS);
            for r in offsets {
                selected.extend_from_slice(&heads[r * HEADS..(r + 1) * HEADS]);
            }
            (last, selected, 1)
        } else {
            let heads = self.outputs(&x, 2 * p, t)?;
            (x, heads, t)
        };
        let z = self.residual(&pair, &heads);
        let half = p * steps;
        Ok(paths
            .iter()
            .enumerate()
            .map(|(k, (_, len))| {
                (0..(*len).min(steps))
                    .map(|i| {
                        let r = k * steps + i;
                        self.calibrate(
                            pair[r * stride],
                            pair[r * stride + 1],
                            (z[r] - z[half + r]) / 2.0,
                            true,
                        )
                    })
                    .collect()
            })
            .collect())
    }

    pub fn trajectories(&self, paths: &[(Vec<f32>, usize)]) -> ApiResult<Vec<Vec<f64>>> {
        self.path_scores(paths, false)
    }

    pub(crate) fn terminal_scores(&self, paths: &[(Vec<f32>, usize)]) -> ApiResult<Vec<Vec<f64>>> {
        self.path_scores(paths, true)
    }
}

#[allow(dead_code)]
fn _unused() -> anyhow::Error {
    anyhow!("")
}
