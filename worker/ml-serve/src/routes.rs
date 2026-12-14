//! Route bodies of `create_app`, in the same evaluation order as the Python handlers.

use serde_json::{Map, Value};

use crate::app::{App, Model};
use crate::error::{ApiError, ApiResult, invalid};
use crate::py;

/// `history(rows)`: attach the replayed or out-of-fold pregame probability for the player's side.
pub fn history(app: &App, rows: &Value) -> ApiResult<Vec<Value>> {
    let mut out = Vec::new();
    for row in py::list(rows)? {
        let mid = py::get(&row, "matchId")?;
        if mid.is_some_and(|m| m.is_array() || m.is_object()) {
            return Err(invalid("TypeError: unhashable"));
        }
        let team = py::get(&row, "teamId")?;
        let blue_or_red = py::in_ints(team, &[100, 200]);
        let replay = mid
            .and_then(Value::as_str)
            .and_then(|m| app.replays.get(m))
            .filter(|r| py::truthy(r));
        let prob = if let Some(replay) = replay.filter(|_| blue_or_red) {
            let p = py::get(replay, "pregameWithHistoryProb")?.filter(|v| !v.is_null());
            Some(match p {
                Some(p) => py::num(p)?,
                None => py::num(py::item(replay, "championOnlyProb")?)?,
            })
        } else {
            mid.and_then(Value::as_str)
                .and_then(|m| app.probabilities.get(m))
                .filter(|_| blue_or_red)
                .copied()
        };
        match prob {
            Some(p) => {
                let mut r: Map<String, Value> = py::object(&row)?.clone();
                let value = if py::eq_int(team.unwrap(), 100) {
                    p
                } else {
                    1.0 - p
                };
                r.insert("pregameProb".into(), py::float(value));
                out.push(Value::Object(r));
            }
            None => out.push(row),
        }
    }
    Ok(out)
}

pub fn analyze(app: &App, body: &Value) -> ApiResult<Value> {
    app.require_model("c5_ratings")?;
    let matches = history(app, py::item(body, "matches")?)?;
    let as_of = py::get(body, "asOfMs")?;
    let catalog = app.kit(None)?;
    crate::personalization::profile(&matches, as_of, Some(&catalog))
}

pub fn review(app: &App, body: &Value) -> ApiResult<Value> {
    crate::review::route(app, body)
}

pub fn draft(app: &App, body: &Value) -> ApiResult<Value> {
    crate::draft::route(app, body)
}

pub fn builds(app: &App, body: &Value) -> ApiResult<Value> {
    match app.require_model("c3_choices")? {
        Model::ChoicesOnnx(onnx) => crate::choices::predict_onnx(onnx, body),
        Model::Choices(model) => {
            let data = app.entities()?;
            let patch = py::item(body, "patch")?;
            let catalog = app.kit(Some(patch))?;
            crate::choices::evaluate(model, &data, body, &catalog)
        }
        _ => Err(ApiError::Internal("slot type".into())),
    }
}

pub fn grade(app: &App, body: &Value) -> ApiResult<Value> {
    crate::pro::route(app, body)
}
