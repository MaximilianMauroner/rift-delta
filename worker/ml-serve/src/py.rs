//! Python semantics over `serde_json::Value` request bodies.
//!
//! Subscripts (`v[key]`) raise `KeyError`/`TypeError` (422) while `.get` on a non-dict raises
//! `AttributeError` (500), matching the handlers registered by `create_app`.

use serde_json::{Map, Number, Value};

use crate::error::{ApiError, ApiResult, internal, invalid};

pub fn item<'a>(v: &'a Value, key: &str) -> ApiResult<&'a Value> {
    match v {
        Value::Object(map) => map
            .get(key)
            .ok_or_else(|| invalid(format!("KeyError: {key}"))),
        _ => Err(invalid(format!("TypeError: subscript {key}"))),
    }
}

/// `v.get(key)`. Returns `Some(Value::Null)` for an explicit JSON null.
pub fn get<'a>(v: &'a Value, key: &str) -> ApiResult<Option<&'a Value>> {
    match v {
        Value::Object(map) => Ok(map.get(key)),
        _ => Err(internal(format!("AttributeError: get {key}"))),
    }
}

/// `v.get(key)` collapsed to `None` when missing or null.
pub fn get_some<'a>(v: &'a Value, key: &str) -> ApiResult<Option<&'a Value>> {
    Ok(get(v, key)?.filter(|x| !x.is_null()))
}

pub fn index(v: &Value, i: i64) -> ApiResult<&Value> {
    match v {
        Value::Array(rows) => {
            let n = rows.len() as i64;
            let j = if i < 0 { i + n } else { i };
            if j < 0 || j >= n {
                return Err(invalid("IndexError"));
            }
            Ok(&rows[j as usize])
        }
        Value::Object(_) => Err(invalid("KeyError: integer key")),
        _ => Err(invalid("TypeError: not subscriptable")),
    }
}

pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|x| x != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
    }
}

pub fn opt_truthy(v: Option<&Value>) -> bool {
    v.is_some_and(truthy)
}

/// `len(v)`.
pub fn len(v: &Value) -> ApiResult<usize> {
    match v {
        Value::Array(a) => Ok(a.len()),
        Value::Object(o) => Ok(o.len()),
        Value::String(s) => Ok(s.chars().count()),
        _ => Err(invalid("TypeError: len")),
    }
}

/// Iterate like `for x in v` over lists, dict keys or string characters.
pub fn list(v: &Value) -> ApiResult<Vec<Value>> {
    match v {
        Value::Array(a) => Ok(a.clone()),
        Value::Object(o) => Ok(o.keys().map(|k| Value::String(k.clone())).collect()),
        Value::String(s) => Ok(s.chars().map(|c| Value::String(c.to_string())).collect()),
        _ => Err(invalid("TypeError: not iterable")),
    }
}

pub fn array(v: &Value) -> ApiResult<&Vec<Value>> {
    match v {
        Value::Array(a) => Ok(a),
        _ => Err(invalid("TypeError: expected list")),
    }
}

pub fn object(v: &Value) -> ApiResult<&Map<String, Value>> {
    match v {
        Value::Object(o) => Ok(o),
        _ => Err(internal("AttributeError: expected dict")),
    }
}

/// A Python number (`bool` is an `int`).
pub fn num(v: &Value) -> ApiResult<f64> {
    match v {
        Value::Number(n) => n.as_f64().ok_or_else(|| invalid("number")),
        Value::Bool(b) => Ok(f64::from(u8::from(*b))),
        _ => Err(invalid("TypeError: expected number")),
    }
}

/// A Python `int` (including `bool`). Floats are rejected.
pub fn int(v: &Value) -> ApiResult<i64> {
    match v {
        Value::Number(n) => n.as_i64().ok_or_else(|| invalid("TypeError: expected int")),
        Value::Bool(b) => Ok(i64::from(*b)),
        _ => Err(invalid("TypeError: expected int")),
    }
}

/// A value that compares equal to an integer (`98`, `98.0`, `True`).
pub fn intlike(v: &Value) -> ApiResult<i64> {
    match v {
        Value::Number(n) if n.as_i64().is_none() => {
            let f = n.as_f64().unwrap_or(f64::NAN);
            if f.fract() == 0.0 && f.is_finite() {
                Ok(f as i64)
            } else {
                Err(invalid("ValueError: not an id"))
            }
        }
        _ => int(v),
    }
}

/// `int(v)` conversion: accepts ints, integral or fractional floats (truncated) and numeric strings.
pub fn to_int(v: &Value) -> ApiResult<i64> {
    match v {
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Ok(i)
            } else {
                let f = n.as_f64().unwrap_or(f64::NAN);
                if !f.is_finite() {
                    return Err(invalid("ValueError: int(nan)"));
                }
                Ok(f.trunc() as i64)
            }
        }
        Value::Bool(b) => Ok(i64::from(*b)),
        Value::String(s) => s
            .trim()
            .parse::<i64>()
            .map_err(|_| invalid("ValueError: int(str)")),
        _ => Err(invalid("TypeError: int()")),
    }
}

pub fn string(v: &Value) -> ApiResult<&str> {
    match v {
        Value::String(s) => Ok(s),
        _ => Err(internal("AttributeError: expected str")),
    }
}

/// Python `==` between JSON values (`1 == 1.0 == True`).
pub fn eq(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(_) | Value::Bool(_), Value::Number(_) | Value::Bool(_)) => {
            num(a).ok() == num(b).ok() && num(a).is_ok()
        }
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(p, q)| eq(p, q))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| eq(v, w)))
        }
        _ => a == b,
    }
}

pub fn eq_int(v: &Value, n: i64) -> bool {
    num(v).is_ok_and(|x| x == n as f64)
}

pub fn in_ints(v: Option<&Value>, options: &[i64]) -> bool {
    v.is_some_and(|v| options.iter().any(|&n| eq_int(v, n)))
}

/// Hash key used for Python dict/set membership of JSON scalars.
pub fn key(v: &Value) -> String {
    match v {
        Value::Number(n) => {
            let f = n.as_f64().unwrap_or(f64::NAN);
            if n.is_f64() && f.fract() != 0.0 {
                format!("f{}", repr(f))
            } else {
                format!("n{}", n.as_i64().unwrap_or(f as i64))
            }
        }
        Value::Bool(b) => format!("n{}", i64::from(*b)),
        Value::Null => "None".into(),
        Value::String(s) => format!("s{s}"),
        other => format!("x{other}"),
    }
}

/// `str(v)` for scalars.
pub fn to_str(v: &Value) -> String {
    match v {
        Value::Null => "None".into(),
        Value::Bool(true) => "True".into(),
        Value::Bool(false) => "False".into(),
        Value::String(s) => s.clone(),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                i.to_string()
            } else if let Some(u) = n.as_u64() {
                u.to_string()
            } else {
                repr(n.as_f64().unwrap_or(f64::NAN))
            }
        }
        other => other.to_string(),
    }
}

/// Python `repr(float)`.
pub fn repr(x: f64) -> String {
    if x.is_nan() {
        return "nan".into();
    }
    if x.is_infinite() {
        return if x > 0.0 { "inf".into() } else { "-inf".into() };
    }
    if x == 0.0 {
        return if x.is_sign_negative() {
            "-0.0".into()
        } else {
            "0.0".into()
        };
    }
    // Shortest round-trip digits from Rust's `{:e}` formatting.
    let sci = format!("{x:e}");
    let (mantissa, exponent) = sci.split_once('e').unwrap_or((&sci, "0"));
    let exponent: i32 = exponent.parse().unwrap_or(0);
    let negative = mantissa.starts_with('-');
    let digits: String = mantissa.chars().filter(|c| c.is_ascii_digit()).collect();
    let sign = if negative { "-" } else { "" };
    if !(-4..16).contains(&exponent) {
        let mut m = digits[..1].to_string();
        if digits.len() > 1 {
            m.push('.');
            m.push_str(&digits[1..]);
        }
        let e = if exponent < 0 {
            format!("-{:02}", -exponent)
        } else {
            format!("+{exponent:02}")
        };
        return format!("{sign}{m}e{e}");
    }
    let point = exponent + 1;
    let body = if point <= 0 {
        format!("0.{}{}", "0".repeat((-point) as usize), digits)
    } else if point as usize >= digits.len() {
        format!("{}{}.0", digits, "0".repeat(point as usize - digits.len()))
    } else {
        format!(
            "{}.{}",
            &digits[..point as usize],
            &digits[point as usize..]
        )
    };
    format!("{sign}{body}")
}

/// Python `f"{x:.{p}f}"`.
pub fn fixed(x: f64, precision: usize) -> String {
    if x.is_nan() {
        return "nan".into();
    }
    if x.is_infinite() {
        return if x > 0.0 { "inf".into() } else { "-inf".into() };
    }
    format!("{x:.precision$}")
}

/// Python `f"{x:+.{p}f}"`.
pub fn signed(x: f64, precision: usize) -> String {
    let text = fixed(x, precision);
    if text.starts_with('-') || x.is_nan() {
        if x.is_nan() { "+nan".into() } else { text }
    } else {
        format!("+{text}")
    }
}

pub fn float(x: f64) -> Value {
    // Non-finite values are kept as a sentinel and rejected by `check_finite`.
    Number::from_f64(x)
        .map(Value::Number)
        .unwrap_or_else(|| Value::String(NON_FINITE.into()))
}

pub const NON_FINITE: &str = "\u{0}__non_finite__";

/// Starlette renders with `allow_nan=False`; a non-finite float raises `ValueError` (422).
pub fn check_finite(v: &Value) -> ApiResult<()> {
    match v {
        Value::String(s) if s == NON_FINITE => {
            Err(invalid("Out of range float values are not JSON compliant"))
        }
        Value::Array(a) => a.iter().try_for_each(check_finite),
        Value::Object(o) => o.values().try_for_each(check_finite),
        _ => Ok(()),
    }
}

pub fn opt_float(x: Option<f64>) -> Value {
    x.map(float).unwrap_or(Value::Null)
}

pub fn err_invalid<T>(message: &str) -> ApiResult<T> {
    Err(ApiError::Invalid(message.into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn python_float_repr() {
        assert_eq!(repr(1.0), "1.0");
        assert_eq!(repr(0.1), "0.1");
        assert_eq!(repr(1e-5), "1e-05");
        assert_eq!(repr(1.5e16), "1.5e+16");
        assert_eq!(repr(123456.789), "123456.789");
        assert_eq!(repr(-0.0001), "-0.0001");
        assert_eq!(fixed(-0.001, 2), "-0.00");
        assert_eq!(signed(0.5, 3), "+0.500");
        assert_eq!(signed(-0.5, 3), "-0.500");
    }

    #[test]
    fn python_equality() {
        assert!(eq(&serde_json::json!(1), &serde_json::json!(1.0)));
        assert!(eq(&serde_json::json!(true), &serde_json::json!(1)));
        assert!(!eq(&serde_json::json!("1"), &serde_json::json!(1)));
        assert_eq!(key(&serde_json::json!(98.0)), key(&serde_json::json!(98)));
    }
}
