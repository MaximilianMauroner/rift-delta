//! SHA-256 for the lake, release receipts and the serving worker. Use ring's
//! CPU-dispatched implementation even on machines without SHA instructions.

use std::fmt::Write;
use std::io::{self, Read};

use ring::digest::{self, SHA256};

pub struct Sha256(digest::Context);

impl Default for Sha256 {
    fn default() -> Self {
        Self(digest::Context::new(&SHA256))
    }
}

impl Sha256 {
    pub fn digest(bytes: impl AsRef<[u8]>) -> [u8; 32] {
        digest::digest(&SHA256, bytes.as_ref())
            .as_ref()
            .try_into()
            .expect("SHA-256 is 32 bytes")
    }

    pub fn update(&mut self, bytes: impl AsRef<[u8]>) {
        self.0.update(bytes.as_ref());
    }

    pub fn finish_hex(self) -> String {
        hex(self.0.finish().as_ref())
    }
}

fn hex(bytes: &[u8]) -> String {
    let mut result = String::with_capacity(2 * bytes.len());
    for byte in bytes {
        write!(&mut result, "{byte:02x}").expect("write to string");
    }
    result
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

pub fn sha256_reader(mut reader: impl Read) -> io::Result<String> {
    let mut sha = Sha256::default();
    let mut buf = vec![0; 1 << 20];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            return Ok(sha.finish_hex());
        }
        sha.update(&buf[..n]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_shot_and_streamed_digests_use_the_same_lowercase_wire_format() {
        let expected = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        assert_eq!(sha256_hex(b"abc"), expected);
        assert_eq!(sha256_reader(&b"abc"[..]).unwrap(), expected);
        let mut streaming = Sha256::default();
        streaming.update(b"a");
        streaming.update(b"bc");
        assert_eq!(streaming.finish_hex(), expected);
        let large = vec![0xa5; (2 << 20) + 1];
        assert_eq!(sha256_reader(&large[..]).unwrap(), sha256_hex(&large));
    }
}
