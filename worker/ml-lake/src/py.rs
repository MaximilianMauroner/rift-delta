//! Python-compatible access to parsed JSON, orjson-compatible serialization
//! and `datetime.fromisoformat` timestamps.

use std::borrow::Cow;
use std::fmt;

use anyhow::{Result, anyhow, bail};
use serde::de::{self, DeserializeSeed, Deserializer, MapAccess, SeqAccess, Visitor};

/// A JSON number as `orjson.loads` produces it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Num {
    /// Every integer that fits i64.
    I64(i64),
    /// Integers above i64::MAX.
    U64(u64),
    F64(f64),
}

impl Num {
    pub fn as_i64(self) -> Option<i64> {
        match self {
            Num::I64(i) => Some(i),
            _ => None,
        }
    }
    pub fn as_u64(self) -> Option<u64> {
        match self {
            Num::I64(i) => u64::try_from(i).ok(),
            Num::U64(u) => Some(u),
            Num::F64(_) => None,
        }
    }
    pub fn as_f64(self) -> Option<f64> {
        Some(match self {
            Num::I64(i) => i as f64,
            Num::U64(u) => u as f64,
            Num::F64(f) => f,
        })
    }
}

impl fmt::Display for Num {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        let mut out = Vec::new();
        dumps(&Value::Number(*self), &mut out);
        f.write_str(&String::from_utf8_lossy(&out))
    }
}

/// Parsed JSON borrowing unescaped strings from the input buffer.
#[derive(Clone, Debug, PartialEq)]
pub enum Value<'a> {
    Null,
    Bool(bool),
    Number(Num),
    String(Cow<'a, str>),
    Array(Vec<Value<'a>>),
    Object(Obj<'a>),
}

/// An insertion-ordered dict: a repeated key keeps its first position and
/// takes the last value, as Python dicts built by `orjson.loads` do.
///
/// Small objects drop duplicates on insert. Larger ones skip that scan: lookups
/// search from the back and iteration merges repeats.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Obj<'a> {
    entries: Vec<(Cow<'a, str>, Value<'a>)>,
    unchecked: bool,
}

const CHECKED_LEN: usize = 16;

impl<'a> Obj<'a> {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn insert(&mut self, k: Cow<'a, str>, v: Value<'a>) {
        if self.unchecked || self.entries.len() >= CHECKED_LEN {
            self.unchecked = true;
            self.entries.push((k, v));
            return;
        }
        match self.entries.iter_mut().find(|(x, _)| *x == k) {
            Some(slot) => slot.1 = v,
            None => self.entries.push((k, v)),
        }
    }
    pub fn get(&self, k: &str) -> Option<&Value<'a>> {
        self.entries
            .iter()
            .rev()
            .find(|(x, _)| x == k)
            .map(|(_, v)| v)
    }
    pub fn contains_key(&self, k: &str) -> bool {
        self.entries.iter().any(|(x, _)| x == k)
    }
    pub fn iter(&self) -> impl Iterator<Item = (&str, &Value<'a>)> {
        let merged = self.unchecked.then(|| {
            let e = &self.entries;
            let mut pos: std::collections::HashMap<&str, usize> =
                std::collections::HashMap::with_capacity(e.len());
            let mut order: Vec<(&str, usize)> = Vec::with_capacity(e.len());
            for (i, (k, _)) in e.iter().enumerate() {
                let key = k.as_ref();
                if let Some(&slot) = pos.get(key) {
                    order[slot].1 = i;
                } else {
                    pos.insert(key, order.len());
                    order.push((key, i));
                }
            }
            order
                .into_iter()
                .map(|(k, idx)| (k, &e[idx].1))
                .collect::<Vec<_>>()
        });
        let plain = (!self.unchecked).then(|| self.entries.iter().map(|(k, v)| (k.as_ref(), v)));
        merged
            .into_iter()
            .flatten()
            .chain(plain.into_iter().flatten())
    }
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

impl<'a> FromIterator<(String, Value<'a>)> for Obj<'a> {
    fn from_iter<T: IntoIterator<Item = (String, Value<'a>)>>(iter: T) -> Self {
        let mut o = Obj::new();
        for (k, v) in iter {
            o.insert(Cow::Owned(k), v);
        }
        o
    }
}

impl<'a> Value<'a> {
    pub fn is_null(&self) -> bool {
        matches!(self, Value::Null)
    }
    pub fn is_boolean(&self) -> bool {
        matches!(self, Value::Bool(_))
    }
    pub fn is_i64(&self) -> bool {
        matches!(self, Value::Number(Num::I64(_)))
    }
    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Value::Bool(b) => Some(*b),
            _ => None,
        }
    }
    pub fn as_i64(&self) -> Option<i64> {
        match self {
            Value::Number(n) => n.as_i64(),
            _ => None,
        }
    }
    pub fn as_f64(&self) -> Option<f64> {
        match self {
            Value::Number(n) => n.as_f64(),
            _ => None,
        }
    }
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Value::String(s) => Some(s),
            _ => None,
        }
    }
    pub fn as_array(&self) -> Option<&Vec<Value<'a>>> {
        match self {
            Value::Array(a) => Some(a),
            _ => None,
        }
    }
    pub fn as_object(&self) -> Option<&Obj<'a>> {
        match self {
            Value::Object(o) => Some(o),
            _ => None,
        }
    }
}

impl fmt::Display for Value<'_> {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        let mut out = Vec::new();
        dumps(self, &mut out);
        f.write_str(&String::from_utf8_lossy(&out))
    }
}

/// Convert a `serde_json::Value` (tests and fixtures).
pub fn from_serde(v: &serde_json::Value) -> Value<'static> {
    match v {
        serde_json::Value::Null => Value::Null,
        serde_json::Value::Bool(b) => Value::Bool(*b),
        serde_json::Value::Number(n) => Value::Number(match (n.as_i64(), n.as_u64()) {
            (Some(i), _) => Num::I64(i),
            (None, Some(u)) => Num::U64(u),
            _ => Num::F64(n.as_f64().unwrap_or(f64::NAN)),
        }),
        serde_json::Value::String(s) => Value::String(Cow::Owned(s.clone())),
        serde_json::Value::Array(a) => Value::Array(a.iter().map(from_serde).collect()),
        serde_json::Value::Object(o) => {
            Value::Object(o.iter().map(|(k, v)| (k.clone(), from_serde(v))).collect())
        }
    }
}

/// Map keys and strings, borrowed when the input has no escapes.
pub struct Text;

impl<'de> DeserializeSeed<'de> for Text {
    type Value = Cow<'de, str>;
    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Cow<'de, str>, D::Error> {
        d.deserialize_str(self)
    }
}

impl<'de> Visitor<'de> for Text {
    type Value = Cow<'de, str>;
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a string")
    }
    fn visit_borrowed_str<E>(self, v: &'de str) -> Result<Self::Value, E> {
        Ok(Cow::Borrowed(v))
    }
    fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
        Ok(Cow::Owned(v.to_owned()))
    }
    fn visit_string<E>(self, v: String) -> Result<Self::Value, E> {
        Ok(Cow::Owned(v))
    }
}

struct ValueVisitor;

impl<'de> Visitor<'de> for ValueVisitor {
    type Value = Value<'de>;
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("any JSON value")
    }
    fn visit_unit<E>(self) -> Result<Value<'de>, E> {
        Ok(Value::Null)
    }
    fn visit_none<E>(self) -> Result<Value<'de>, E> {
        Ok(Value::Null)
    }
    fn visit_bool<E>(self, v: bool) -> Result<Value<'de>, E> {
        Ok(Value::Bool(v))
    }
    fn visit_i64<E>(self, v: i64) -> Result<Value<'de>, E> {
        Ok(Value::Number(Num::I64(v)))
    }
    fn visit_u64<E>(self, v: u64) -> Result<Value<'de>, E> {
        Ok(Value::Number(
            i64::try_from(v).map_or(Num::U64(v), Num::I64),
        ))
    }
    fn visit_f64<E>(self, v: f64) -> Result<Value<'de>, E> {
        Ok(Value::Number(Num::F64(v)))
    }
    fn visit_borrowed_str<E>(self, v: &'de str) -> Result<Value<'de>, E> {
        Ok(Value::String(Cow::Borrowed(v)))
    }
    fn visit_str<E>(self, v: &str) -> Result<Value<'de>, E> {
        Ok(Value::String(Cow::Owned(v.to_owned())))
    }
    fn visit_string<E>(self, v: String) -> Result<Value<'de>, E> {
        Ok(Value::String(Cow::Owned(v)))
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value<'de>, A::Error> {
        let mut out = Vec::with_capacity(seq.size_hint().unwrap_or(0));
        while let Some(v) = seq.next_element()? {
            out.push(v);
        }
        Ok(Value::Array(out))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value<'de>, A::Error> {
        let mut out = Obj::new();
        while let Some(k) = map.next_key_seed(Text)? {
            let v = map.next_value()?;
            out.insert(k, v);
        }
        Ok(Value::Object(out))
    }
}

impl<'de> serde::Deserialize<'de> for Value<'de> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(ValueVisitor)
    }
}

pub use de::IgnoredAny;

/// Parse JSON with orjson-compatible values.
pub fn loads(body: &[u8]) -> Result<Value<'_>> {
    Ok(serde_json::from_slice(body)?)
}

/// `v` as a dict, or a Python-style type error.
pub fn obj<'a, 'j>(v: &'a Value<'j>, what: &str) -> Result<&'a Obj<'j>> {
    v.as_object()
        .ok_or_else(|| anyhow!("{what}: expected object"))
}

/// `o[k]` (KeyError when missing).
pub fn key<'a, 'j>(o: &'a Obj<'j>, k: &str) -> Result<&'a Value<'j>> {
    o.get(k).ok_or_else(|| anyhow!("KeyError: {k}"))
}

/// `o.get(k)`, with JSON null mapped to Python None.
pub fn get<'a, 'j>(o: &'a Obj<'j>, k: &str) -> Option<&'a Value<'j>> {
    o.get(k).filter(|v| !v.is_null())
}

/// `o.get(k, o.get(other))`: a present key wins even when it is null.
pub fn get_or<'a, 'j>(o: &'a Obj<'j>, k: &str, other: &str) -> Option<&'a Value<'j>> {
    if o.contains_key(k) {
        get(o, k)
    } else {
        get(o, other)
    }
}

/// Python truthiness of an optional value.
pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(a)) => !a.is_empty(),
        Some(Value::Object(o)) => !o.is_empty(),
    }
}

/// A Python int (bools excluded, as pyarrow rejects them for integer columns).
pub fn int(v: Option<&Value>, what: &str) -> Result<Option<i64>> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) => match n.as_i64() {
            Some(i) => Ok(Some(i)),
            None => bail!("{what}: expected integer, got {n}"),
        },
        Some(other) => bail!("{what}: expected integer, got {other}"),
    }
}

pub fn req_int(v: Option<&Value>, what: &str) -> Result<i64> {
    int(v, what)?.ok_or_else(|| anyhow!("{what}: expected integer, got None"))
}

pub fn i32_of(v: Option<i64>, what: &str) -> Result<Option<i32>> {
    v.map(|i| i32::try_from(i).map_err(|_| anyhow!("{what}: {i} out of int32 range")))
        .transpose()
}

pub fn int32(v: Option<&Value>, what: &str) -> Result<Option<i32>> {
    i32_of(int(v, what)?, what)
}

pub fn string(v: Option<&Value>, what: &str) -> Result<Option<String>> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.to_string())),
        Some(other) => bail!("{what}: expected str, got {other}"),
    }
}

pub fn boolean(v: Option<&Value>, what: &str) -> Result<Option<bool>> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(other) => bail!("{what}: expected bool, got {other}"),
    }
}

/// Python list indexing, including negative indices.
pub fn py_index(i: i64, len: usize) -> Result<usize> {
    let j = if i < 0 { i + len as i64 } else { i };
    if j < 0 || j >= len as i64 {
        bail!("IndexError: list index {i} out of range");
    }
    Ok(j as usize)
}

#[inline]
fn write_u64(mut v: u64, out: &mut Vec<u8>) {
    if v == 0 {
        out.push(b'0');
        return;
    }
    let mut buf = [0u8; 20];
    let mut pos = buf.len();
    while v > 0 {
        pos -= 1;
        buf[pos] = b'0' + (v % 10) as u8;
        v /= 10;
    }
    out.extend_from_slice(&buf[pos..]);
}

#[inline]
fn write_i64(v: i64, out: &mut Vec<u8>) {
    if v < 0 {
        out.push(b'-');
        write_u64(v.unsigned_abs(), out);
    } else {
        write_u64(v as u64, out);
    }
}

/// Byte-identical to `orjson.dumps(v)` for values produced by `orjson.loads`.
pub fn dumps(v: &Value, out: &mut Vec<u8>) {
    match v {
        Value::Null => out.extend_from_slice(b"null"),
        Value::Bool(true) => out.extend_from_slice(b"true"),
        Value::Bool(false) => out.extend_from_slice(b"false"),
        Value::Number(Num::I64(i)) => write_i64(*i, out),
        Value::Number(Num::U64(u)) => write_u64(*u, out),
        Value::Number(Num::F64(f)) => write_float(*f, out),
        Value::String(s) => write_str(s, out),
        Value::Array(a) => {
            out.push(b'[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                dumps(x, out);
            }
            out.push(b']');
        }
        Value::Object(o) => dumps_obj(o, out),
    }
}

pub fn dumps_obj(o: &Obj, out: &mut Vec<u8>) {
    out.push(b'{');
    for (i, (k, x)) in o.iter().enumerate() {
        if i > 0 {
            out.push(b',');
        }
        write_str(k, out);
        out.push(b':');
        dumps(x, out);
    }
    out.push(b'}');
}

fn write_str(s: &str, out: &mut Vec<u8>) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    out.push(b'"');
    let bytes = s.as_bytes();
    let mut start = 0;
    for (i, &b) in bytes.iter().enumerate() {
        let esc: &[u8] = match b {
            b'"' => b"\\\"",
            b'\\' => b"\\\\",
            b'\n' => b"\\n",
            b'\t' => b"\\t",
            b'\r' => b"\\r",
            0x08 => b"\\b",
            0x0c => b"\\f",
            0x00..=0x1f => b"",
            _ => continue,
        };
        out.extend_from_slice(&bytes[start..i]);
        if esc.is_empty() {
            out.extend_from_slice(&[
                b'\\',
                b'u',
                b'0',
                b'0',
                HEX[(b >> 4) as usize],
                HEX[(b & 15) as usize],
            ]);
        } else {
            out.extend_from_slice(esc);
        }
        start = i + 1;
    }
    out.extend_from_slice(&bytes[start..]);
    out.push(b'"');
}

/// orjson float format: shortest round-trip digits, fixed notation for
/// decimal exponents in [-5, 15], otherwise `1.5e-7` / `1e+16`.
pub fn write_float(f: f64, out: &mut Vec<u8>) {
    if !f.is_finite() {
        out.extend_from_slice(b"null");
        return;
    }
    let sci = format!("{f:e}");
    let (mant, exp) = sci.split_once('e').expect("LowerExp has an exponent");
    let exp: i32 = exp.parse().expect("integer exponent");
    let (neg, mant) = match mant.strip_prefix('-') {
        Some(m) => (true, m),
        None => (false, mant),
    };
    let digits: String = mant.chars().filter(|c| *c != '.').collect();
    let mut s = String::new();
    if neg {
        s.push('-');
    }
    if (-5..=15).contains(&exp) {
        if exp >= 0 {
            let point = exp as usize + 1;
            if digits.len() <= point {
                s.push_str(&digits);
                s.extend(std::iter::repeat_n('0', point - digits.len()));
                s.push_str(".0");
            } else {
                s.push_str(&digits[..point]);
                s.push('.');
                s.push_str(&digits[point..]);
            }
        } else {
            s.push_str("0.");
            s.extend(std::iter::repeat_n('0', (-exp - 1) as usize));
            s.push_str(&digits);
        }
    } else {
        s.push_str(&digits[..1]);
        if digits.len() > 1 {
            s.push('.');
            s.push_str(&digits[1..]);
        }
        s.push('e');
        s.push(if exp > 0 { '+' } else { '-' });
        s.push_str(&exp.unsigned_abs().to_string());
    }
    out.extend_from_slice(s.as_bytes());
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn month_days(y: i64, m: i64) -> i64 {
    match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        _ if (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 => 29,
        _ => 28,
    }
}

struct Cursor<'a> {
    b: &'a [u8],
    i: usize,
}

impl Cursor<'_> {
    fn digits(&mut self, n: usize) -> Option<i64> {
        let s = self.b.get(self.i..self.i + n)?;
        if !s.iter().all(u8::is_ascii_digit) {
            return None;
        }
        self.i += n;
        Some(s.iter().fold(0, |a, d| a * 10 + i64::from(d - b'0')))
    }
    fn peek(&self) -> Option<u8> {
        self.b.get(self.i).copied()
    }
    fn eat(&mut self, c: u8) -> bool {
        if self.peek() == Some(c) {
            self.i += 1;
            true
        } else {
            false
        }
    }
    fn done(&self) -> bool {
        self.i == self.b.len()
    }
    /// `HH[:MM[:SS[.f+]]]` or basic `HH[MM[SS[.f+]]]`; returns microseconds.
    fn clock(&mut self) -> Option<i64> {
        let h = self.digits(2)?;
        let extended = self.peek() == Some(b':');
        let mut parts = [h, 0, 0];
        let mut micros = 0;
        for slot in parts.iter_mut().skip(1) {
            if self.done() || matches!(self.peek(), Some(b'Z' | b'+' | b'-')) {
                break;
            }
            if extended && !self.eat(b':') {
                return None;
            }
            *slot = self.digits(2)?;
        }
        if matches!(self.peek(), Some(b'.' | b',')) {
            self.i += 1;
            let mut n = 0;
            while let Some(d) = self.peek().filter(u8::is_ascii_digit) {
                if n < 6 {
                    micros = micros * 10 + i64::from(d - b'0');
                }
                n += 1;
                self.i += 1;
            }
            for _ in n..6 {
                micros *= 10;
            }
        }
        let [h, m, s] = parts;
        if h > 23 || m > 59 || s > 59 {
            return None;
        }
        Some(((h * 60 + m) * 60 + s) * 1_000_000 + micros)
    }
}

/// `round(datetime.fromisoformat(s).timestamp() * 1000)` with naive times as UTC.
/// Covers calendar dates (extended and basic), times and offsets; ISO week
/// dates are rejected.
pub fn iso_millis(s: &str) -> Option<i64> {
    let mut c = Cursor {
        b: s.as_bytes(),
        i: 0,
    };
    let y = c.digits(4)?;
    let extended = c.eat(b'-');
    let m = c.digits(2)?;
    if extended && !c.eat(b'-') {
        return None;
    }
    let d = c.digits(2)?;
    if !(1..=12).contains(&m) || d < 1 || d > month_days(y, m) || y < 1 {
        return None;
    }
    let mut micros = days_from_civil(y, m, d) * 86_400_000_000;
    if !c.done() {
        c.i += s[c.i..].chars().next()?.len_utf8();
        micros += c.clock()?;
        match c.peek() {
            None => {}
            Some(b'Z') => {
                c.i += 1;
            }
            Some(sign @ (b'+' | b'-')) => {
                c.i += 1;
                let offset = c.clock()?;
                micros -= if sign == b'+' { offset } else { -offset };
            }
            Some(_) => return None,
        }
        if !c.done() {
            return None;
        }
    }
    Some(((micros as f64 / 1e6) * 1000.0).round_ties_even() as i64)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dump(s: &str) -> String {
        let mut out = Vec::new();
        dumps(&loads(s.as_bytes()).unwrap(), &mut out);
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn orjson_floats_and_strings() {
        // Expected values come from orjson 3.13.
        for (input, want) in [
            ("1e20", "1e+20"),
            ("1e16", "1e+16"),
            ("1e15", "1000000000000000.0"),
            ("1.5e-7", "1.5e-7"),
            ("0.1", "0.1"),
            ("1.0", "1.0"),
            ("-0.0", "-0.0"),
            ("123456789.125", "123456789.125"),
            ("1e300", "1e+300"),
            ("5e-324", "5e-324"),
            ("1e-5", "0.00001"),
            ("1.2345e-5", "0.000012345"),
            ("3e-6", "3e-6"),
            ("12345678901234567.0", "1.2345678901234568e+16"),
            ("18446744073709551615", "18446744073709551615"),
            ("-9223372036854775808", "-9223372036854775808"),
        ] {
            assert_eq!(dump(input), want, "{input}");
        }
        assert_eq!(
            dump(r#"{"b":"a\"\\\n\t\u0001\u007fé /\b\f\r","a":[1,null,true]}"#),
            "{\"b\":\"a\\\"\\\\\\n\\t\\u0001\u{7f}\u{e9}\u{2028}/\\b\\f\\r\",\"a\":[1,null,true]}"
        );
    }

    #[test]
    fn duplicate_keys_follow_python_dicts() {
        let small = r#"{"a":1,"b":2,"a":3}"#;
        assert_eq!(dump(small), r#"{"a":3,"b":2}"#);
        let keys: Vec<String> = (0..20).map(|i| format!("\"k{i}\":{i}")).collect();
        let big = format!("{{{},\"k3\":99,\"k0\":-1}}", keys.join(","));
        let want: Vec<String> = (0..20)
            .map(|i| {
                format!(
                    "\"k{i}\":{}",
                    [-1, 1, 2, 99].get(i).copied().unwrap_or(i as i64)
                )
            })
            .collect();
        assert_eq!(dump(&big), format!("{{{}}}", want.join(",")));
        let v = loads(big.as_bytes()).unwrap();
        assert_eq!(
            v.as_object().unwrap().get("k3").and_then(Value::as_i64),
            Some(99)
        );
    }

    #[test]
    fn iso_matches_python() {
        // Expected values come from CPython 3.12 datetime.fromisoformat.
        for (s, want) in [
            ("2026-12-11T16:56:46.596Z", Some(1797008206596)),
            ("2026-12-11T16:56:46.5964567Z", Some(1797008206596)),
            ("2026-12-11T16:56:46.5Z", Some(1797008206500)),
            ("2026-12-11", Some(1796947200000)),
            ("2026-12-11T16:56", Some(1797008160000)),
            ("2026-12-11T16", Some(1797004800000)),
            ("2026-12-11 16:56:46+01:00", Some(1797004606000)),
            ("2026-12-11T16:56:46.596+0130", Some(1797002806596)),
            ("20261211T165646Z", Some(1797008206000)),
            ("2026-12-11T16:56:46,596Z", Some(1797008206596)),
            ("2026-12-11T24:00:00", None),
            ("2026-12-11T16:56:46.Z", Some(1797008206000)),
            ("2026-12-11x16:56:46", Some(1797008206000)),
            ("", None),
            ("garbage", None),
        ] {
            assert_eq!(iso_millis(s), want, "{s}");
        }
    }
}
