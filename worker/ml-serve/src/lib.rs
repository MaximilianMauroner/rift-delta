//! Native Rust port of the `rift_ml.serve.app` inference sidecar.

// Index loops mirror the NumPy expressions they reproduce bit for bit.
#![allow(
    clippy::needless_range_loop,
    clippy::type_complexity,
    clippy::chunks_exact_to_as_chunks
)]

pub mod app;
pub mod catalog;
pub mod choices;
pub mod control;
pub mod draft;
pub mod encode;
pub mod entities;
pub mod error;
pub mod generation;
pub mod http;
pub mod lake;
pub mod lgb;
pub mod lru;
pub mod manifest;
pub mod npz;
pub mod numeric;
pub mod onnx;
pub mod personalization;
pub mod pro;
pub mod products;
pub mod py;
pub mod pyjson;
pub mod ratings;
pub mod review;
pub mod routes;
pub mod timeline;
pub mod world;
