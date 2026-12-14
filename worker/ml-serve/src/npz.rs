//! Minimal `.npz` reader: zip members holding `.npy` arrays, never unpickling.
//!
//! `validate` streams every member (so a 170 MB covariance is checked without being held in
//! memory), `load` materializes the numeric and unicode arrays checkpoints use.

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;

use anyhow::{Context, Result, anyhow, bail};

const MAGIC: &[u8; 6] = b"\x93NUMPY";

#[derive(Debug, Clone)]
pub enum Data {
    F32(Vec<f32>),
    F64(Vec<f64>),
    I64(Vec<i64>),
    I32(Vec<i32>),
    Bool(Vec<bool>),
    Str(Vec<String>),
}

#[derive(Debug, Clone)]
pub struct Array {
    pub shape: Vec<usize>,
    pub data: Data,
}

impl Array {
    pub fn len(&self) -> usize {
        self.shape.iter().product()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn f32(&self) -> Result<Vec<f32>> {
        Ok(match &self.data {
            Data::F32(v) => v.clone(),
            Data::F64(v) => v.iter().map(|&x| x as f32).collect(),
            Data::I64(v) => v.iter().map(|&x| x as f32).collect(),
            Data::I32(v) => v.iter().map(|&x| x as f32).collect(),
            Data::Bool(v) => v.iter().map(|&x| f32::from(u8::from(x))).collect(),
            Data::Str(_) => bail!("string array"),
        })
    }

    pub fn f64(&self) -> Result<Vec<f64>> {
        Ok(match &self.data {
            Data::F32(v) => v.iter().map(|&x| f64::from(x)).collect(),
            Data::F64(v) => v.clone(),
            Data::I64(v) => v.iter().map(|&x| x as f64).collect(),
            Data::I32(v) => v.iter().map(|&x| f64::from(x)).collect(),
            Data::Bool(v) => v.iter().map(|&x| f64::from(u8::from(x))).collect(),
            Data::Str(_) => bail!("string array"),
        })
    }

    pub fn i64(&self) -> Result<Vec<i64>> {
        Ok(match &self.data {
            Data::I64(v) => v.clone(),
            Data::I32(v) => v.iter().map(|&x| i64::from(x)).collect(),
            Data::Bool(v) => v.iter().map(|&x| i64::from(x)).collect(),
            _ => bail!("expected integer array"),
        })
    }

    pub fn strings(&self) -> Result<Vec<String>> {
        match &self.data {
            Data::Str(v) => Ok(v.clone()),
            _ => bail!("expected unicode array"),
        }
    }
}

#[derive(Debug, Clone)]
struct Header {
    descr: String,
    fortran: bool,
    shape: Vec<usize>,
}

fn itemsize(descr: &str) -> Result<usize> {
    let kind = descr
        .chars()
        .nth(1)
        .ok_or_else(|| anyhow!("bad descr {descr}"))?;
    if kind == 'O' {
        bail!("Object arrays cannot be loaded when allow_pickle=False");
    }
    let n: usize = descr[2..]
        .parse()
        .with_context(|| format!("bad descr {descr}"))?;
    Ok(if kind == 'U' { 4 * n } else { n })
}

fn parse_header(text: &str) -> Result<Header> {
    let field = |name: &str| -> Result<&str> {
        let key = format!("'{name}':");
        let start = text
            .find(&key)
            .ok_or_else(|| anyhow!("header lacks {name}"))?
            + key.len();
        Ok(text[start..].trim_start())
    };
    let descr_raw = field("descr")?;
    if !descr_raw.starts_with('\'') {
        bail!("structured dtypes are unsupported");
    }
    let end = descr_raw[1..]
        .find('\'')
        .ok_or_else(|| anyhow!("bad descr"))?;
    let descr = descr_raw[1..1 + end].to_string();
    let fortran = field("fortran_order")?.starts_with("True");
    let shape_raw = field("shape")?;
    let close = shape_raw.find(')').ok_or_else(|| anyhow!("bad shape"))?;
    let shape = shape_raw[1..close]
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            s.trim_end_matches('L')
                .parse::<usize>()
                .context("bad shape")
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(Header {
        descr,
        fortran,
        shape,
    })
}

fn read_header(reader: &mut impl Read) -> Result<Option<Header>> {
    let mut magic = [0u8; 6];
    let mut got = 0;
    while got < 6 {
        let n = reader.read(&mut magic[got..])?;
        if n == 0 {
            break;
        }
        got += n;
    }
    if got < 6 || &magic != MAGIC {
        return Ok(None);
    }
    let mut version = [0u8; 2];
    reader.read_exact(&mut version)?;
    let length = if version[0] == 1 {
        let mut b = [0u8; 2];
        reader.read_exact(&mut b)?;
        usize::from(u16::from_le_bytes(b))
    } else if version[0] == 2 || version[0] == 3 {
        let mut b = [0u8; 4];
        reader.read_exact(&mut b)?;
        u32::from_le_bytes(b) as usize
    } else {
        bail!("unsupported npy version {}", version[0]);
    };
    let mut header = vec![0u8; length];
    reader.read_exact(&mut header)?;
    let text = if version[0] == 3 {
        String::from_utf8(header)?
    } else {
        header.iter().map(|&b| b as char).collect()
    };
    parse_header(&text).map(Some)
}

/// What `np.load(path, allow_pickle=False)` plus reading every member would reject.
pub fn validate(path: &Path) -> Result<()> {
    let file = BufReader::new(File::open(path)?);
    let mut archive = zip::ZipArchive::new(file).context("not a zip archive")?;
    for i in 0..archive.len() {
        let mut member = archive.by_index(i)?;
        let Some(header) = read_header(&mut member)? else {
            continue;
        };
        let need = itemsize(&header.descr)? * header.shape.iter().product::<usize>();
        let have = std::io::copy(&mut member, &mut std::io::sink())? as usize;
        if have < need {
            bail!("EOF: reading array data, expected {need} bytes got {have}");
        }
    }
    Ok(())
}

fn decode(header: &Header, bytes: &[u8]) -> Result<Data> {
    let count: usize = header.shape.iter().product();
    let descr = header.descr.as_str();
    let little = !descr.starts_with('>');
    macro_rules! numbers {
        ($t:ty, $n:expr) => {{
            if bytes.len() < count * $n {
                bail!("truncated array");
            }
            bytes[..count * $n]
                .chunks_exact($n)
                .map(|c| {
                    let a: [u8; $n] = c.try_into().unwrap();
                    if little {
                        <$t>::from_le_bytes(a)
                    } else {
                        <$t>::from_be_bytes(a)
                    }
                })
                .collect::<Vec<$t>>()
        }};
    }
    Ok(match &descr[1..] {
        "f4" => Data::F32(numbers!(f32, 4)),
        "f8" => Data::F64(numbers!(f64, 8)),
        "i8" => Data::I64(numbers!(i64, 8)),
        "u8" => Data::I64(numbers!(u64, 8).into_iter().map(|x| x as i64).collect()),
        "i4" => Data::I32(numbers!(i32, 4)),
        "u4" => Data::I64(numbers!(u32, 4).into_iter().map(i64::from).collect()),
        "i2" => Data::I32(numbers!(i16, 2).into_iter().map(i32::from).collect()),
        "i1" => Data::I32(bytes[..count].iter().map(|&b| i32::from(b as i8)).collect()),
        "u1" => Data::I32(bytes[..count].iter().map(|&b| i32::from(b)).collect()),
        "b1" => Data::Bool(bytes[..count].iter().map(|&b| b != 0).collect()),
        other if other.starts_with('U') => {
            let n: usize = other[1..].parse()?;
            let mut out = Vec::with_capacity(count);
            for chunk in bytes[..count * 4 * n].chunks_exact(4 * n) {
                let mut s = String::new();
                for c in chunk.chunks_exact(4) {
                    let a: [u8; 4] = c.try_into().unwrap();
                    let code = if little {
                        u32::from_le_bytes(a)
                    } else {
                        u32::from_be_bytes(a)
                    };
                    if code == 0 {
                        break;
                    }
                    s.push(char::from_u32(code).ok_or_else(|| anyhow!("bad unicode"))?);
                }
                out.push(s);
            }
            Data::Str(out)
        }
        other => bail!("unsupported dtype {other}"),
    })
}

/// Reorder a Fortran-ordered buffer into C order.
fn to_c_order<T: Clone>(shape: &[usize], data: Vec<T>) -> Vec<T> {
    if shape.len() < 2 {
        return data;
    }
    let n = data.len();
    let mut out = Vec::with_capacity(n);
    let mut index = vec![0usize; shape.len()];
    for _ in 0..n {
        let mut offset = 0;
        let mut stride = 1;
        for (d, &i) in index.iter().enumerate() {
            offset += i * stride;
            stride *= shape[d];
        }
        out.push(data[offset].clone());
        for d in (0..shape.len()).rev() {
            index[d] += 1;
            if index[d] < shape[d] {
                break;
            }
            index[d] = 0;
        }
    }
    out
}

pub fn load(path: &Path) -> Result<HashMap<String, Array>> {
    load_filtered(path, |_| true)
}

pub fn load_filtered(path: &Path, keep: impl Fn(&str) -> bool) -> Result<HashMap<String, Array>> {
    let file =
        BufReader::new(File::open(path).with_context(|| format!("open {}", path.display()))?);
    let mut archive = zip::ZipArchive::new(file)?;
    let mut out = HashMap::new();
    for i in 0..archive.len() {
        let mut member = archive.by_index(i)?;
        let name = member.name().to_string();
        let key = name.strip_suffix(".npy").unwrap_or(&name).to_string();
        if !keep(&key) {
            continue;
        }
        let Some(header) = read_header(&mut member)? else {
            continue;
        };
        let mut bytes = Vec::with_capacity(member.size() as usize);
        member.read_to_end(&mut bytes)?;
        let mut data = decode(&header, &bytes).with_context(|| format!("member {name}"))?;
        if header.fortran {
            data = match data {
                Data::F32(v) => Data::F32(to_c_order(&header.shape, v)),
                Data::F64(v) => Data::F64(to_c_order(&header.shape, v)),
                Data::I64(v) => Data::I64(to_c_order(&header.shape, v)),
                Data::I32(v) => Data::I32(to_c_order(&header.shape, v)),
                Data::Bool(v) => Data::Bool(to_c_order(&header.shape, v)),
                Data::Str(v) => Data::Str(to_c_order(&header.shape, v)),
            };
        }
        out.insert(
            key,
            Array {
                shape: header.shape,
                data,
            },
        );
    }
    Ok(out)
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::io::Write;

    pub fn npy(descr: &str, shape: &[usize], fortran: bool, body: &[u8]) -> Vec<u8> {
        let dims = match shape.len() {
            0 => String::new(),
            1 => format!("{},", shape[0]),
            _ => shape
                .iter()
                .map(|d| d.to_string())
                .collect::<Vec<_>>()
                .join(", "),
        };
        let mut header = format!(
            "{{'descr': '{descr}', 'fortran_order': {}, 'shape': ({dims}), }}",
            if fortran { "True" } else { "False" }
        );
        while (10 + header.len() + 1) % 64 != 0 {
            header.push(' ');
        }
        header.push('\n');
        let mut out = MAGIC.to_vec();
        out.extend([1u8, 0]);
        out.extend((header.len() as u16).to_le_bytes());
        out.extend(header.as_bytes());
        out.extend(body);
        out
    }

    pub fn write_npz(path: &Path, members: &[(&str, &str, Vec<usize>, Vec<u8>)]) {
        let mut zip = zip::ZipWriter::new(File::create(path).unwrap());
        for (name, descr, shape, body) in members {
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            zip.start_file(format!("{name}.npy"), options).unwrap();
            zip.write_all(&npy(descr, shape, false, body)).unwrap();
        }
        zip.finish().unwrap();
    }

    #[test]
    fn reads_numeric_unicode_and_fortran_arrays() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.npz");
        let floats: Vec<u8> = [1.0f32, 2.0, 3.0, 4.0, 5.0, 6.0]
            .iter()
            .flat_map(|x| x.to_le_bytes())
            .collect();
        let text: Vec<u8> = ["16.1", "16.24"]
            .iter()
            .flat_map(|s| {
                let mut v: Vec<u8> = s.chars().flat_map(|c| (c as u32).to_le_bytes()).collect();
                v.resize(20, 0);
                v
            })
            .collect();
        let mut zip = zip::ZipWriter::new(File::create(&path).unwrap());
        let options = zip::write::SimpleFileOptions::default();
        zip.start_file("m.npy", options).unwrap();
        zip.write_all(&npy("<f4", &[2, 3], false, &floats)).unwrap();
        zip.start_file("f.npy", options).unwrap();
        zip.write_all(&npy("<f4", &[2, 3], true, &floats)).unwrap();
        zip.start_file("p.npy", options).unwrap();
        zip.write_all(&npy("<U5", &[2], false, &text)).unwrap();
        zip.start_file("s.npy", options).unwrap();
        zip.write_all(&npy("<i8", &[], false, &7i64.to_le_bytes()))
            .unwrap();
        zip.finish().unwrap();
        validate(&path).unwrap();
        let arrays = load(&path).unwrap();
        assert_eq!(
            arrays["m"].f32().unwrap(),
            vec![1.0, 2.0, 3.0, 4.0, 5.0, 6.0]
        );
        assert_eq!(
            arrays["f"].f32().unwrap(),
            vec![1.0, 3.0, 5.0, 2.0, 4.0, 6.0]
        );
        assert_eq!(arrays["p"].strings().unwrap(), vec!["16.1", "16.24"]);
        assert_eq!(arrays["s"].i64().unwrap(), vec![7]);
        assert!(arrays["s"].shape.is_empty());
    }
}
