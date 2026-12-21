//! `json.loads` error positions and messages (CPython 3.12 scanner), so `json_invalid`
//! validation details match FastAPI. Valid documents are then parsed by `serde_json`.

use serde_json::Value;

struct Scanner<'a> {
    s: Vec<char>,
    _text: &'a str,
}

type Fail = (usize, &'static str);

/// Raised by `scan_once` (`StopIteration(idx)`), reported by the caller as "Expecting value".
enum Scan {
    Stop(usize),
    Error(Fail),
}

impl From<Fail> for Scan {
    fn from(f: Fail) -> Self {
        Scan::Error(f)
    }
}

const WS: [char; 4] = [' ', '\t', '\n', '\r'];

impl Scanner<'_> {
    fn ws(&self, mut i: usize) -> usize {
        while i < self.s.len() && WS.contains(&self.s[i]) {
            i += 1;
        }
        i
    }

    fn at(&self, i: usize) -> Option<char> {
        self.s.get(i).copied()
    }

    fn starts(&self, i: usize, word: &str) -> bool {
        let w: Vec<char> = word.chars().collect();
        self.s.len() >= i + w.len() && self.s[i..i + w.len()] == w[..]
    }

    fn scan(&self, idx: usize) -> Result<usize, Scan> {
        let Some(c) = self.at(idx) else {
            return Err(Scan::Stop(idx));
        };
        match c {
            '"' => Ok(self.string(idx + 1)?),
            '{' => self.object(idx + 1),
            '[' => self.array(idx + 1),
            'n' if self.starts(idx, "null") => Ok(idx + 4),
            't' if self.starts(idx, "true") => Ok(idx + 4),
            'f' if self.starts(idx, "false") => Ok(idx + 5),
            'N' if self.starts(idx, "NaN") => Ok(idx + 3),
            'I' if self.starts(idx, "Infinity") => Ok(idx + 8),
            '-' if self.starts(idx, "-Infinity") => Ok(idx + 9),
            _ => self.number(idx).ok_or(Scan::Stop(idx)),
        }
    }

    fn number(&self, idx: usize) -> Option<usize> {
        let mut i = idx;
        if self.at(i) == Some('-') {
            i += 1;
        }
        match self.at(i) {
            Some('0') => i += 1,
            Some(c) if c.is_ascii_digit() => {
                while self.at(i).is_some_and(|c| c.is_ascii_digit()) {
                    i += 1;
                }
            }
            _ => return None,
        }
        if self.at(i) == Some('.') && self.at(i + 1).is_some_and(|c| c.is_ascii_digit()) {
            i += 1;
            while self.at(i).is_some_and(|c| c.is_ascii_digit()) {
                i += 1;
            }
        }
        if matches!(self.at(i), Some('e' | 'E')) {
            let mut j = i + 1;
            if matches!(self.at(j), Some('+' | '-')) {
                j += 1;
            }
            if self.at(j).is_some_and(|c| c.is_ascii_digit()) {
                while self.at(j).is_some_and(|c| c.is_ascii_digit()) {
                    j += 1;
                }
                i = j;
            }
        }
        Some(i)
    }

    fn string(&self, begin: usize) -> Result<usize, Fail> {
        let mut i = begin;
        loop {
            let Some(c) = self.at(i) else {
                return Err((begin - 1, "Unterminated string starting at"));
            };
            match c {
                '"' => return Ok(i + 1),
                '\\' => {
                    let Some(e) = self.at(i + 1) else {
                        return Err((begin - 1, "Unterminated string starting at"));
                    };
                    if e == 'u' {
                        let hex = |k: usize| {
                            (0..4).all(|d| self.at(k + d).is_some_and(|c| c.is_ascii_hexdigit()))
                        };
                        if !hex(i + 2) {
                            return Err((i, "Invalid \\uXXXX escape"));
                        }
                        i += 6;
                    } else if "\"\\/bfnrt".contains(e) {
                        i += 2;
                    } else {
                        return Err((i, "Invalid \\escape"));
                    }
                }
                c if (c as u32) < 0x20 => return Err((i, "Invalid control character at")),
                _ => i += 1,
            }
        }
    }

    fn object(&self, mut end: usize) -> Result<usize, Scan> {
        let mut next = self.at(end);
        if next != Some('"') {
            if next.is_some_and(|c| WS.contains(&c)) {
                end = self.ws(end);
                next = self.at(end);
            }
            if next == Some('}') {
                return Ok(end + 1);
            }
            if next != Some('"') {
                return Err((end, "Expecting property name enclosed in double quotes").into());
            }
        }
        end += 1;
        loop {
            end = self.string(end)?;
            if self.at(end) != Some(':') {
                end = self.ws(end);
                if self.at(end) != Some(':') {
                    return Err((end, "Expecting ':' delimiter").into());
                }
            }
            end = self.ws(end + 1);
            end = match self.scan(end) {
                Ok(e) => e,
                Err(Scan::Stop(at)) => return Err((at, "Expecting value").into()),
                Err(e) => return Err(e),
            };
            end = self.ws(end);
            let next = self.at(end);
            end += 1;
            match next {
                Some('}') => return Ok(end),
                Some(',') => {}
                _ => return Err((end - 1, "Expecting ',' delimiter").into()),
            }
            end = self.ws(end);
            let next = self.at(end);
            end += 1;
            if next != Some('"') {
                return Err((end - 1, "Expecting property name enclosed in double quotes").into());
            }
        }
    }

    fn array(&self, mut end: usize) -> Result<usize, Scan> {
        end = self.ws(end);
        if self.at(end) == Some(']') {
            return Ok(end + 1);
        }
        loop {
            end = match self.scan(end) {
                Ok(e) => e,
                Err(Scan::Stop(at)) => return Err((at, "Expecting value").into()),
                Err(e) => return Err(e),
            };
            end = self.ws(end);
            let next = self.at(end);
            end += 1;
            match next {
                Some(']') => return Ok(end),
                Some(',') => {}
                _ => return Err((end - 1, "Expecting ',' delimiter").into()),
            }
            end = self.ws(end);
        }
    }
}

/// Fast-path `serde_json::from_str` on valid JSON (which is also valid Python JSON); fall back
/// to the CPython-compatible grammar scanner only on errors to reproduce `(char position, message)`.
pub fn loads(text: &str) -> Result<Value, (usize, String)> {
    if let Ok(value) = serde_json::from_str::<Value>(text) {
        return Ok(value);
    }
    let scanner = Scanner {
        s: text.chars().collect(),
        _text: text,
    };
    let start = scanner.ws(0);
    let end = match scanner.scan(start) {
        Ok(e) => e,
        Err(Scan::Stop(at)) => return Err((at, "Expecting value".into())),
        Err(Scan::Error((at, msg))) => return Err((at, msg.into())),
    };
    let end = scanner.ws(end);
    if end != scanner.s.len() {
        return Err((end, "Extra data".into()));
    }
    // NaN/Infinity are valid Python JSON but have no serde_json representation.
    Err((0, "Out of range float values are not JSON compliant".into()))
}

#[cfg(test)]
mod tests {
    use super::loads;

    #[test]
    fn matches_cpython_messages() {
        assert_eq!(
            loads("{bad").unwrap_err(),
            (
                1,
                "Expecting property name enclosed in double quotes".into()
            )
        );
        assert_eq!(
            loads("{\"a\":1").unwrap_err(),
            (6, "Expecting ',' delimiter".into())
        );
        assert_eq!(loads("  ").unwrap_err(), (2, "Expecting value".into()));
        assert_eq!(loads("{\"a\":1} x").unwrap_err(), (8, "Extra data".into()));
        assert_eq!(loads("[").unwrap_err(), (1, "Expecting value".into()));
        assert_eq!(
            loads("{\"a\":tru}").unwrap_err(),
            (5, "Expecting value".into())
        );
        assert_eq!(
            loads("{\"a\" 1}").unwrap_err(),
            (5, "Expecting ':' delimiter".into())
        );
        assert_eq!(
            loads("{\"a\":1,}").unwrap_err(),
            (
                7,
                "Expecting property name enclosed in double quotes".into()
            )
        );
        assert_eq!(
            loads("\"abc").unwrap_err(),
            (0, "Unterminated string starting at".into())
        );
        assert!(loads("{\"a\": [1, 2.5e3, -0, true, null, \"\\u00e9\"]}").is_ok());
    }
}
