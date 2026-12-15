//! Checks against retained checkpoints and the Python reference stack. Each test skips (passes
//! with a note) when the artifacts or the Python environment are not present on this machine.

use std::path::{Path, PathBuf};
use std::process::Command;

fn artifacts() -> PathBuf {
    std::env::var_os("RIFT_TEST_ARTIFACTS")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/home/codex/work/rift-delta/.agents/artifacts"))
}

fn python() -> Option<PathBuf> {
    let path = std::env::var_os("RIFT_ML_PYTHON")
        .map(PathBuf::from)
        .unwrap_or_else(|| artifacts().join("ml-venv/bin/python"));
    path.is_file().then_some(path)
}

fn skip(reason: &str) {
    eprintln!("skipped: {reason}");
}

/// Deterministic pseudo-random rows with NaNs, zeros and out-of-range values.
fn rows(n: usize, width: usize) -> Vec<Vec<f64>> {
    let mut state = 0x9e37_79b9_7f4a_7c15u64;
    (0..n)
        .map(|_| {
            (0..width)
                .map(|_| {
                    state ^= state << 13;
                    state ^= state >> 7;
                    state ^= state << 17;
                    match state % 11 {
                        0 => f64::NAN,
                        1 => 0.0,
                        _ => ((state >> 11) as f64 / (1u64 << 53) as f64 - 0.3) * 40.0,
                    }
                })
                .collect()
        })
        .collect()
}

#[test]
fn lightgbm_text_models_match_python_lightgbm() {
    let dir = artifacts().join("models-v2/c5_ratings");
    let Some(python) = python() else {
        return skip("no Python environment");
    };
    if !dir.is_dir() {
        return skip("no retained c5_ratings");
    }
    for entry in std::fs::read_dir(&dir).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().and_then(|e| e.to_str()) != Some("lgb") {
            continue;
        }
        let booster = rift_ml_serve::lgb::Booster::load(&path).unwrap();
        let data = rows(64, booster.num_features);
        let input = serde_json::to_string(
            &data
                .iter()
                .map(|r| {
                    r.iter()
                        .map(|v| if v.is_nan() { None } else { Some(*v) })
                        .collect::<Vec<_>>()
                })
                .collect::<Vec<_>>(),
        )
        .unwrap();
        let script = "import json, sys, numpy as np, lightgbm as lgb\n\
             rows = np.array(json.loads(sys.stdin.read()), dtype=float)\n\
             b = lgb.Booster(model_file=sys.argv[1])\n\
             print(json.dumps([b.predict(rows).tolist(), b.predict(rows, raw_score=True).tolist()]))";
        let mut child = Command::new(&python)
            .args(["-I", "-c", script, path.to_str().unwrap()])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        use std::io::Write;
        child
            .stdin
            .take()
            .unwrap()
            .write_all(input.as_bytes())
            .unwrap();
        let output = child.wait_with_output().unwrap();
        if !output.status.success() {
            return skip("lightgbm is not importable");
        }
        let expected: (Vec<f64>, Vec<f64>) = serde_json::from_slice(&output.stdout).unwrap();
        for (i, row) in data.iter().enumerate() {
            let p = booster.predict(row, false);
            let r = booster.predict(row, true);
            assert!(
                (p - expected.0[i]).abs() <= 1e-9,
                "{} row {i}: {p} != {}",
                path.display(),
                expected.0[i]
            );
            assert!(
                (r - expected.1[i]).abs() <= 1e-9,
                "{} row {i}: {r} != {}",
                path.display(),
                expected.1[i]
            );
        }
    }
}

#[test]
fn retained_draft_value_loads_and_recommends() {
    let dir = artifacts().join("models-v2/c4_draft");
    if !dir.is_dir() {
        return skip("no retained c4_draft");
    }
    let model = rift_ml_serve::draft::Value::load(Path::new(&dir)).unwrap();
    assert_eq!(model.predict(&[[0; 10]]).unwrap(), [0.5]);
    let body = serde_json::json!({
        "userSide": "blue", "userPickSlot": 1, "userRole": "TOP",
        "blue": [{}, {}, {}, {}, {}], "red": [{}, {"championId": 103, "hover": true}, {}, {}, {}],
        "pool": [], "mastery": {},
    });
    let out =
        rift_ml_serve::draft::recommend(&model, &body).unwrap_or_else(|e| panic!("{:?}", e.body()));
    assert_eq!(out["roleInference"].as_array().unwrap().len(), 10);
    assert!(!out["ranking"].as_array().unwrap().is_empty());
}

/// A locked champion with C3 unmounted: the recommendation still returns, with `postLock` null.
#[test]
fn retained_draft_route_omits_post_lock_without_c3() {
    let dir = artifacts().join("models-v2/c4_draft");
    if !dir.join("manifest.json").is_file() {
        return skip("no retained c4_draft");
    }
    let root = tempfile::tempdir().unwrap();
    std::os::unix::fs::symlink(&dir, root.path().join("c4_draft")).unwrap();
    let empty = tempfile::tempdir().unwrap();
    let app = rift_ml_serve::app::App::new(rift_ml_serve::app::Config {
        root: root.path().to_path_buf(),
        lake: empty.path().to_path_buf(),
        ddragon: empty.path().to_path_buf(),
        catalog: empty.path().to_path_buf(),
    });
    let body = serde_json::json!({
        "patch": null, "userSide": "blue", "userPickSlot": 1, "userRole": "TOP",
        "blue": [{"championId": 266}, {}, {}, {}, {}],
        "red": [{}, {"championId": 103, "hover": true}, {}, {}, {}],
        "pool": [], "mastery": {},
    });
    let out =
        rift_ml_serve::routes::draft(&app, &body).unwrap_or_else(|e| panic!("{:?}", e.body()));
    assert!(out["postLock"].is_null(), "{}", out["postLock"]);
    assert_eq!(out["roleInference"].as_array().unwrap().len(), 10);
    assert!(out["personalization"].is_object());
}

#[test]
fn retained_manifests_verify() {
    let root = artifacts().join("models-v2");
    if !root.is_dir() {
        return skip("no retained models-v2");
    }
    for slot in rift_ml_serve::manifest::MODEL_SLOTS {
        let dir = root.join(slot);
        if dir.join("manifest.json").is_file() {
            rift_ml_serve::manifest::verify(&dir, Some(slot))
                .unwrap_or_else(|e| panic!("{slot}: {e:#}"));
        }
    }
}

#[test]
fn retained_world_model_loads_with_onnx_runtime() {
    let dir = artifacts().join("models-v2/c2_world");
    if !dir.is_dir() || !rift_ml_serve::onnx::available() {
        return skip("no retained c2_world or ORT_DYLIB_PATH");
    }
    let runtime = rift_ml_serve::world::Runtime::load(&dir).unwrap_or_else(|e| panic!("{e:#}"));
    assert!(runtime.branches.is_some());
}
