//! Native evaluator for the LightGBM text model format (`Booster.save_model`).
//!
//! Mirrors `Tree::Decision`: numerical splits with `MissingType` None/Zero/NaN and the
//! default-left bit, categorical bitset splits, and the objective output transform.

use std::path::Path;

use anyhow::{Context, Result, anyhow, bail};

const CATEGORICAL: i8 = 1;
const DEFAULT_LEFT: i8 = 2;
const ZERO_THRESHOLD: f64 = 1e-35;

#[derive(Debug, Clone)]
struct Tree {
    split_feature: Vec<usize>,
    threshold: Vec<f64>,
    decision_type: Vec<i8>,
    left: Vec<i32>,
    right: Vec<i32>,
    leaf_value: Vec<f64>,
    cat_boundaries: Vec<usize>,
    cat_threshold: Vec<u32>,
}

impl Tree {
    fn leaf(&self, row: &[f64]) -> f64 {
        if self.split_feature.is_empty() {
            return self.leaf_value[0];
        }
        let mut node: i32 = 0;
        while node >= 0 {
            let n = node as usize;
            let raw = row.get(self.split_feature[n]).copied().unwrap_or(0.0);
            // Dense rows drop near-zero values, which then read back as 0.0.
            let fval = if raw.abs() <= ZERO_THRESHOLD {
                0.0
            } else {
                raw
            };
            let dt = self.decision_type[n];
            node = if dt & CATEGORICAL != 0 {
                self.categorical(fval, n)
            } else {
                self.numerical(fval, n, dt)
            };
        }
        self.leaf_value[(!node) as usize]
    }

    fn leaf_f32(&self, row: &[f32]) -> f64 {
        if self.split_feature.is_empty() {
            return self.leaf_value[0];
        }
        let mut node: i32 = 0;
        while node >= 0 {
            let n = node as usize;
            let raw = row
                .get(self.split_feature[n])
                .map_or(0.0, |&v| f64::from(v));
            let fval = if raw.abs() <= ZERO_THRESHOLD {
                0.0
            } else {
                raw
            };
            let dt = self.decision_type[n];
            node = if dt & CATEGORICAL != 0 {
                self.categorical(fval, n)
            } else {
                self.numerical(fval, n, dt)
            };
        }
        self.leaf_value[(!node) as usize]
    }

    fn numerical(&self, mut fval: f64, n: usize, dt: i8) -> i32 {
        let missing = (dt >> 2) & 3;
        if fval.is_nan() && missing != 2 {
            fval = 0.0;
        }
        if (missing == 1 && fval.abs() <= ZERO_THRESHOLD) || (missing == 2 && fval.is_nan()) {
            return if dt & DEFAULT_LEFT != 0 {
                self.left[n]
            } else {
                self.right[n]
            };
        }
        if fval <= self.threshold[n] {
            self.left[n]
        } else {
            self.right[n]
        }
    }

    /// `Tree::CategoricalDecision` as of LightGBM 4.x: NaN always goes right, whatever the
    /// node's missing type and even when category 0 is in the bitset, so NaN must not be
    /// routed like category 0 (checked against `lightgbm==4.7.0`, see the tests).
    fn categorical(&self, fval: f64, n: usize) -> i32 {
        if fval.is_nan() {
            return self.right[n];
        }
        let int_fval = fval as i32;
        if int_fval < 0 {
            return self.right[n];
        }
        let cat = self.threshold[n] as usize;
        let start = self.cat_boundaries[cat];
        let words = &self.cat_threshold[start..self.cat_boundaries[cat + 1]];
        let word = int_fval as usize / 32;
        if word < words.len() && (words[word] >> (int_fval as usize % 32)) & 1 == 1 {
            self.left[n]
        } else {
            self.right[n]
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Transform {
    Identity,
    Sigmoid(f64),
    Exp,
}

#[derive(Debug, Clone)]
pub struct Booster {
    trees: Vec<Tree>,
    transform: Transform,
    average: bool,
    pub num_features: usize,
}

fn values<T: std::str::FromStr>(text: &str) -> Result<Vec<T>> {
    text.split_whitespace()
        .map(|v| v.parse::<T>().map_err(|_| anyhow!("bad value {v}")))
        .collect()
}

fn parse_f64s(text: &str) -> Result<Vec<f64>> {
    text.split_whitespace()
        .map(|v| match v {
            "inf" | "+inf" => Ok(f64::INFINITY),
            "-inf" => Ok(f64::NEG_INFINITY),
            "nan" | "-nan" => Ok(f64::NAN),
            _ => v.parse::<f64>().map_err(|_| anyhow!("bad float {v}")),
        })
        .collect()
}

impl Booster {
    pub fn load(path: &Path) -> Result<Self> {
        let text =
            std::fs::read_to_string(path).with_context(|| format!("read {}", path.display()))?;
        Self::parse(&text)
    }

    pub fn parse(text: &str) -> Result<Self> {
        let mut transform = Transform::Identity;
        let mut average = false;
        let mut num_features = 0;
        let mut trees = Vec::new();
        let mut lines = text.lines().peekable();
        while let Some(line) = lines.next() {
            if line.starts_with("end of trees") {
                break;
            }
            if let Some(rest) = line.strip_prefix("objective=") {
                let mut parts = rest.split_whitespace();
                let name = parts.next().unwrap_or("");
                let options: Vec<&str> = parts.collect();
                let option = |key: &str| {
                    options
                        .iter()
                        .find_map(|o| o.strip_prefix(&format!("{key}:")))
                        .and_then(|v| v.parse::<f64>().ok())
                };
                transform = match name {
                    "binary" | "cross_entropy" | "xentropy" => {
                        Transform::Sigmoid(option("sigmoid").unwrap_or(1.0))
                    }
                    "poisson" | "gamma" | "tweedie" => Transform::Exp,
                    "multiclass"
                    | "multiclassova"
                    | "lambdarank"
                    | "rank_xendcg"
                    | "cross_entropy_lambda" => {
                        bail!("unsupported objective {name}")
                    }
                    _ => Transform::Identity,
                };
                if name == "binary" && option("sigmoid").is_none() {
                    transform = Transform::Sigmoid(1.0);
                }
            } else if line == "average_output" {
                average = true;
            } else if let Some(rest) = line.strip_prefix("max_feature_idx=") {
                num_features = rest.trim().parse::<usize>()? + 1;
            } else if let Some(rest) = line.strip_prefix("num_class=") {
                if rest.trim() != "1" {
                    bail!("multiclass models are unsupported");
                }
            } else if line.starts_with("Tree=") {
                let mut fields = std::collections::HashMap::new();
                while let Some(next) = lines.peek() {
                    if next.is_empty()
                        || next.starts_with("Tree=")
                        || next.starts_with("end of trees")
                    {
                        break;
                    }
                    let next = lines.next().unwrap();
                    if let Some((k, v)) = next.split_once('=') {
                        fields.insert(k.to_string(), v.to_string());
                    }
                }
                let get = |k: &str| fields.get(k).map(String::as_str).unwrap_or("");
                if get("is_linear") == "1" {
                    bail!("linear trees are unsupported");
                }
                let num_leaves: usize = get("num_leaves").parse().context("num_leaves")?;
                let leaf_value = parse_f64s(get("leaf_value"))?;
                if leaf_value.len() != num_leaves {
                    bail!("leaf_value length");
                }
                let tree = if num_leaves <= 1 {
                    Tree {
                        split_feature: vec![],
                        threshold: vec![],
                        decision_type: vec![],
                        left: vec![],
                        right: vec![],
                        leaf_value,
                        cat_boundaries: vec![],
                        cat_threshold: vec![],
                    }
                } else {
                    let tree = Tree {
                        split_feature: values(get("split_feature"))?,
                        threshold: parse_f64s(get("threshold"))?,
                        decision_type: values(get("decision_type"))?,
                        left: values(get("left_child"))?,
                        right: values(get("right_child"))?,
                        leaf_value,
                        cat_boundaries: values(get("cat_boundaries"))?,
                        cat_threshold: values(get("cat_threshold"))?,
                    };
                    let n = num_leaves - 1;
                    if [
                        tree.split_feature.len(),
                        tree.threshold.len(),
                        tree.decision_type.len(),
                        tree.left.len(),
                        tree.right.len(),
                    ]
                    .iter()
                    .any(|&l| l != n)
                    {
                        bail!("inconsistent tree arrays");
                    }
                    tree
                };
                trees.push(tree);
            }
        }
        if trees.is_empty() {
            bail!("model has no trees");
        }
        Ok(Booster {
            trees,
            transform,
            average,
            num_features,
        })
    }

    pub fn raw(&self, row: &[f64]) -> f64 {
        let mut sum = 0.0;
        for tree in &self.trees {
            sum += tree.leaf(row);
        }
        if self.average {
            sum / self.trees.len() as f64
        } else {
            sum
        }
    }

    /// `Booster.predict(row)` (transformed) or `raw_score=True`.
    pub fn predict(&self, row: &[f64], raw_score: bool) -> f64 {
        let z = self.raw(row);
        if raw_score {
            return z;
        }
        match self.transform {
            Transform::Identity => z,
            Transform::Sigmoid(s) => 1.0 / (1.0 + (-s * z).exp()),
            Transform::Exp => z.exp(),
        }
    }

    // Keep a tree hot across nearby review states. Accumulate trees in the
    // original order for every row, including models with average_output.
    fn score_block(&self, features: &[f32], scores: &mut [f64], width: usize) {
        for (block, output) in features.chunks(64 * width).zip(scores.chunks_mut(64)) {
            for tree in &self.trees {
                for (score, row) in output.iter_mut().zip(block.chunks_exact(width)) {
                    *score += tree.leaf_f32(row);
                }
            }
            if self.average {
                for score in output {
                    *score /= self.trees.len() as f64;
                }
            }
        }
    }

    /// Raw scores over a row-major matrix of `f32` features, reading visited features directly
    /// without widening the entire row and parallelizing across rows when large.
    pub fn raw_rows_f32(&self, data: &[f32], width: usize) -> Vec<f64> {
        let n_rows = data.len() / width;
        let mut out = vec![0.0; n_rows];
        if n_rows < 256 {
            self.score_block(data, &mut out, width);
            return out;
        }
        let threads = std::thread::available_parallelism()
            .map_or(1, |t| t.get())
            .clamp(1, 4);
        if threads <= 1 {
            self.score_block(data, &mut out, width);
            return out;
        }
        let chunk_rows = n_rows.div_ceil(threads);
        let chunk_elems = chunk_rows * width;
        std::thread::scope(|scope| {
            for (part, scores) in data.chunks(chunk_elems).zip(out.chunks_mut(chunk_rows)) {
                scope.spawn(move || self.score_block(part, scores, width));
            }
        });
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MODEL: &str = "tree\nversion=v4\nnum_class=1\nnum_tree_per_iteration=1\nlabel_index=0\nmax_feature_idx=1\nobjective=binary sigmoid:1\n\nTree=0\nnum_leaves=3\nnum_cat=1\nsplit_feature=1 0\nsplit_gain=1 1\nthreshold=0 0.5\ndecision_type=1 10\nleft_child=1 -1\nright_child=-3 -2\nleaf_value=0.1 0.2 0.3\ncat_boundaries=0 1\ncat_threshold=6\nshrinkage=1\n\n\nTree=1\nnum_leaves=1\nleaf_value=0.05\n\nend of trees\n";

    #[test]
    fn matrix_preserves_tree_order_and_missing_decisions() {
        let mut model = Booster::parse(MODEL).unwrap();
        let inputs = [0.0, 0.2, 0.5, 0.8, f32::NAN, 1.0, 2.0, -1.0, 1e-36];
        for n in [0, 1, 63, 64, 65, 255, 256, 511] {
            let rows: Vec<_> = inputs.iter().copied().cycle().take(n * 2).collect();
            for average in [false, true] {
                model.average = average;
                let expected: Vec<_> = rows
                    .chunks_exact(2)
                    .map(|row| model.raw(&[row[0].into(), row[1].into()]))
                    .collect();
                assert_eq!(model.raw_rows_f32(&rows, 2), expected);
            }
        }
    }

    #[test]
    fn evaluates_categorical_numerical_and_missing() {
        let b = Booster::parse(MODEL).unwrap();
        // Category 1 and 2 go left to the numerical node (feature 0, NaN missing, default left).
        assert!((b.raw(&[0.2, 1.0]) - 0.15).abs() < 1e-12);
        assert!((b.raw(&[0.7, 2.0]) - 0.25).abs() < 1e-12);
        assert!((b.raw(&[f64::NAN, 2.0]) - 0.15).abs() < 1e-12);
        assert!((b.raw(&[0.2, 3.0]) - 0.35).abs() < 1e-12);
        assert!((b.raw(&[0.2, -1.0]) - 0.35).abs() < 1e-12);
        assert!((b.raw(&[0.2, f64::NAN]) - 0.35).abs() < 1e-12);
        let p = b.predict(&[0.2, 1.0], false);
        assert!((p - 1.0 / (1.0 + (-0.15f64).exp())).abs() < 1e-12);
    }

    /// One categorical stump on feature 1 with category 0 in the bitset, for each missing type.
    fn category_zero_stump(decision_type: i8) -> Booster {
        Booster::parse(&format!(
            "tree\nversion=v4\nmax_feature_idx=1\nobjective=regression\n\nTree=0\nnum_leaves=2\nnum_cat=1\nsplit_feature=1\nsplit_gain=1\nthreshold=0\ndecision_type={decision_type}\nleft_child=-1\nright_child=-2\nleaf_value=0.1 0.3\ncat_boundaries=0 1\ncat_threshold=1\nshrinkage=1\n\n\nend of trees\n"
        ))
        .unwrap()
    }

    /// Pinned against `lightgbm==4.7.0` `Booster(model_str=...).predict` on the same stumps:
    /// `[[0, nan], [0, 0], [0, 1], [0, -1]] -> [0.3, 0.1, 0.3, 0.3]` for decision types 1
    /// (None), 5 (Zero), 9 (NaN), 3 and 11 (default-left bit set).
    #[test]
    fn categorical_nan_goes_right_for_every_missing_type() {
        for dt in [1, 3, 5, 9, 11] {
            let b = category_zero_stump(dt);
            assert_eq!(b.raw(&[0.0, f64::NAN]), 0.3, "decision_type={dt} NaN");
            assert_eq!(b.raw(&[0.0, 0.0]), 0.1, "decision_type={dt} category 0");
            assert_eq!(b.raw(&[0.0, 1.0]), 0.3, "decision_type={dt} category 1");
            assert_eq!(b.raw(&[0.0, -1.0]), 0.3, "decision_type={dt} negative");
        }
    }
}
