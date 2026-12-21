//! ONNX Runtime sessions through `ort` with `load-dynamic`.
//!
//! The runtime library is opened from `ORT_DYLIB_PATH` on first use. Without it every ONNX
//! slot fails to load, which the server reports as `model_untrained` like any other load error.

use std::borrow::Cow;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use anyhow::{Result, anyhow, bail};
use ort::environment::Environment;
use ort::session::{Session, SessionInputValue};
use ort::value::{TensorElementType, ValueType};

static ENVIRONMENT: OnceLock<std::result::Result<Environment, String>> = OnceLock::new();

/// The runtime library path from `ORT_DYLIB_PATH`, if the file exists.
pub fn dylib_path() -> Option<PathBuf> {
    let path = PathBuf::from(std::env::var_os("ORT_DYLIB_PATH")?);
    path.is_file().then_some(path)
}

pub fn available() -> bool {
    environment().is_ok()
}

fn environment() -> Result<&'static Environment> {
    ENVIRONMENT
        .get_or_init(|| {
            let path = dylib_path().ok_or_else(|| {
                "ORT_DYLIB_PATH is not set to an ONNX Runtime library".to_string()
            })?;
            let builder = ort::init_from(&path)
                .map_err(|e| format!("cannot load {}: {e}", path.display()))?;
            builder
                .with_name("rift-ml-serve")
                .build()
                .map_err(|e| e.to_string())
        })
        .as_ref()
        .map_err(|e| anyhow!("{e}"))
}

#[derive(Debug, Clone)]
pub enum Tensor {
    F32(Vec<usize>, Vec<f32>),
    F64(Vec<usize>, Vec<f64>),
    I64(Vec<usize>, Vec<i64>),
    Bool(Vec<usize>, Vec<bool>),
}

#[derive(Debug, Clone, Copy)]
pub enum TensorView<'a> {
    F32(&'a [usize], &'a [f32]),
    Bool(&'a [usize], &'a [bool]),
}

impl Tensor {
    pub fn shape(&self) -> &[usize] {
        match self {
            Tensor::F32(s, _) | Tensor::F64(s, _) | Tensor::I64(s, _) | Tensor::Bool(s, _) => s,
        }
    }

    pub fn into_f32(self) -> Result<(Vec<usize>, Vec<f32>)> {
        match self {
            Tensor::F32(s, v) => Ok((s, v)),
            _ => bail!("expected a float tensor"),
        }
    }
}

pub struct Onnx {
    session: Mutex<Session>,
    pub inputs: Vec<(String, TensorElementType)>,
    pub outputs: Vec<String>,
}

fn element(ty: &ValueType) -> Result<TensorElementType> {
    match ty {
        ValueType::Tensor { ty, .. } => Ok(*ty),
        other => bail!("unsupported ONNX value {other:?}"),
    }
}

/// `RIFT_ML_ORT_THREADS` clamped to 1–2 (default 1, like Python's `intra_op_num_threads = 1`),
/// so concurrent requests cannot multiply into a CPU-saturating thread pool.
pub fn ort_threads() -> usize {
    parse_ort_threads(std::env::var("RIFT_ML_ORT_THREADS").ok().as_deref())
}

pub fn parse_ort_threads(value: Option<&str>) -> usize {
    value
        .and_then(|v| v.trim().parse::<usize>().ok())
        .unwrap_or(1)
        .clamp(1, 2)
}

impl Onnx {
    pub fn load(path: &Path) -> Result<Self> {
        let env = environment()?;
        let session = Session::builder(env)
            .map_err(|e| anyhow!("{e}"))?
            .with_intra_threads(ort_threads())
            .map_err(|e| anyhow!("{e}"))?
            .with_inter_threads(1)
            .map_err(|e| anyhow!("{e}"))?
            .commit_from_file(path)
            .map_err(|e| anyhow!("{}: {e}", path.display()))?;
        let inputs = session
            .inputs()
            .iter()
            .map(|i| Ok((i.name().to_string(), element(i.dtype())?)))
            .collect::<Result<Vec<_>>>()?;
        let outputs = session
            .outputs()
            .iter()
            .map(|o| o.name().to_string())
            .collect();
        Ok(Onnx {
            session: Mutex::new(session),
            inputs,
            outputs,
        })
    }

    pub fn run(&self, inputs: Vec<(String, Tensor)>) -> Result<Vec<(String, Tensor)>> {
        let mut values: Vec<(Cow<'static, str>, SessionInputValue<'static>)> = Vec::new();
        for (name, tensor) in inputs {
            let value: SessionInputValue = match tensor {
                Tensor::F32(s, v) => ort::value::Tensor::from_array((s, v))
                    .map_err(|e| anyhow!("{e}"))?
                    .into(),
                Tensor::F64(s, v) => ort::value::Tensor::from_array((s, v))
                    .map_err(|e| anyhow!("{e}"))?
                    .into(),
                Tensor::I64(s, v) => ort::value::Tensor::from_array((s, v))
                    .map_err(|e| anyhow!("{e}"))?
                    .into(),
                Tensor::Bool(s, v) => ort::value::Tensor::from_array((s, v))
                    .map_err(|e| anyhow!("{e}"))?
                    .into(),
            };
            values.push((Cow::Owned(name), value));
        }
        let mut session = self
            .session
            .lock()
            .map_err(|_| anyhow!("ONNX session poisoned"))?;
        let outputs = session.run(values).map_err(|e| anyhow!("{e}"))?;
        let mut result = Vec::new();
        for (name, value) in outputs.iter() {
            let ty = element(value.dtype())?;
            let tensor = match ty {
                TensorElementType::Float32 => {
                    let (shape, data) = value
                        .try_extract_tensor::<f32>()
                        .map_err(|e| anyhow!("{e}"))?;
                    Tensor::F32(shape.iter().map(|&d| d as usize).collect(), data.to_vec())
                }
                TensorElementType::Float64 => {
                    let (shape, data) = value
                        .try_extract_tensor::<f64>()
                        .map_err(|e| anyhow!("{e}"))?;
                    Tensor::F64(shape.iter().map(|&d| d as usize).collect(), data.to_vec())
                }
                TensorElementType::Int64 => {
                    let (shape, data) = value
                        .try_extract_tensor::<i64>()
                        .map_err(|e| anyhow!("{e}"))?;
                    Tensor::I64(shape.iter().map(|&d| d as usize).collect(), data.to_vec())
                }
                TensorElementType::Bool => {
                    let (shape, data) = value
                        .try_extract_tensor::<bool>()
                        .map_err(|e| anyhow!("{e}"))?;
                    Tensor::Bool(shape.iter().map(|&d| d as usize).collect(), data.to_vec())
                }
                other => bail!("unsupported output type {other:?}"),
            };
            result.push((name.to_string(), tensor));
        }
        Ok(result)
    }

    /// Run a graph with a single `f32` output.
    pub fn run_f32(&self, inputs: Vec<(String, Tensor)>) -> Result<(Vec<usize>, Vec<f32>)> {
        self.run(inputs)?
            .into_iter()
            .next()
            .ok_or_else(|| anyhow!("no outputs"))?
            .1
            .into_f32()
    }

    /// Run a graph with borrowed tensor views and a single `f32` output.
    pub fn run_f32_view<'a>(
        &self,
        inputs: Vec<(&'a str, TensorView<'a>)>,
    ) -> Result<(Vec<usize>, Vec<f32>)> {
        let mut values: Vec<(Cow<'a, str>, SessionInputValue<'a>)> =
            Vec::with_capacity(inputs.len());
        for (name, tensor) in inputs {
            let value: SessionInputValue<'a> = match tensor {
                TensorView::F32(s, v) => ort::value::TensorRef::from_array_view((s, v))
                    .map_err(|e| anyhow!("{e}"))?
                    .into(),
                TensorView::Bool(s, v) => ort::value::TensorRef::from_array_view((s, v))
                    .map_err(|e| anyhow!("{e}"))?
                    .into(),
            };
            values.push((Cow::Borrowed(name), value));
        }
        let mut session = self
            .session
            .lock()
            .map_err(|_| anyhow!("ONNX session poisoned"))?;
        let outputs = session.run(values).map_err(|e| anyhow!("{e}"))?;
        let (_, value) = outputs.iter().next().ok_or_else(|| anyhow!("no outputs"))?;
        match element(value.dtype())? {
            TensorElementType::Float32 => {
                let (shape, data) = value
                    .try_extract_tensor::<f32>()
                    .map_err(|e| anyhow!("{e}"))?;
                Ok((shape.iter().map(|&d| d as usize).collect(), data.to_vec()))
            }
            _ => bail!("expected a float tensor"),
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn missing_runtime_is_reported_not_panicking() {
        if super::dylib_path().is_none() {
            assert!(super::Onnx::load(std::path::Path::new("/nonexistent.onnx")).is_err());
        }
    }
}
