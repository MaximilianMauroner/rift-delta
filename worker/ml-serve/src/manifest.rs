//! `rift_ml.contracts.manifest.verify_manifest`, checked before any slot is loaded.

use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use rift_ml_lake::checksum::Sha256;
use serde_json::{Map, Value};

use crate::npz;
use crate::py;

pub const MODEL_SLOTS: [&str; 9] = [
    "c1_entities",
    "c2_world",
    "c3_choices",
    "c4_draft",
    "c5_ratings",
    "p1_state_space",
    "p2_rapm",
    "p3_pro_draft",
    "p4_style",
];

const SUFFIXES: [&str; 5] = [".onnx", ".npz", ".json", ".lgb", ".txt"];

/// `PurePath.suffix`.
pub fn suffix(name: &str) -> &str {
    match name.rfind('.') {
        Some(i) if i > 0 && i < name.len() - 1 => &name[i..],
        _ => "",
    }
}

/// `sorted(root.rglob("*"))` without following directory symlinks.
fn walk(root: &Path) -> Result<Vec<PathBuf>> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in fs::read_dir(&dir).with_context(|| format!("read {}", dir.display()))? {
            let path = entry?.path();
            let meta = fs::symlink_metadata(&path)?;
            if meta.is_dir() {
                stack.push(path.clone());
            }
            out.push(path);
        }
    }
    // Python sorts PurePath by its parts; component-wise ordering matches that.
    out.sort_by(|a, b| a.components().cmp(b.components()));
    Ok(out)
}

fn relative(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/")
}

/// The digest table `_manifest` would compute, as an ordered JSON object.
pub fn compute(root: &Path, slot: &str) -> Result<Value> {
    if !MODEL_SLOTS.contains(&slot) {
        bail!("Unknown model slot");
    }
    let mut files = BTreeMap::new();
    for path in walk(root)? {
        let meta = fs::symlink_metadata(&path)?;
        if meta.file_type().is_symlink() {
            bail!("Linked checkpoint file");
        }
        if meta.is_dir() || path == root.join("manifest.json") {
            continue;
        }
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let ext = suffix(&name);
        if !SUFFIXES.contains(&ext) {
            bail!("Unsupported checkpoint {}", path.display());
        }
        let mut file = fs::File::open(&path)?;
        let mut hasher = Sha256::default();
        let mut buffer = vec![0u8; 1 << 20];
        let mut first = true;
        loop {
            let n = file.read(&mut buffer)?;
            if n == 0 {
                break;
            }
            if first && buffer[0] == 0x80 {
                bail!("Pickle payload");
            }
            first = false;
            hasher.update(&buffer[..n]);
        }
        files.insert(relative(root, &path), hasher.finish_hex());
        if ext == ".npz" {
            npz::validate(&path).with_context(|| format!("npz {}", path.display()))?;
        }
    }
    if files.is_empty() {
        bail!("Missing checkpoint files");
    }
    let mut sha = Map::new();
    // `sorted(rglob)` order equals the sorted relative POSIX path for flat and nested files.
    for (k, v) in files {
        sha.insert(k, Value::String(v));
    }
    let mut out = Map::new();
    out.insert("version".into(), Value::from(1));
    out.insert("slot".into(), Value::String(slot.into()));
    out.insert("sha256".into(), Value::Object(sha));
    Ok(Value::Object(out))
}

/// `verify_manifest(directory, slot)`: the stored manifest must equal the recomputed one.
pub fn verify(root: &Path, slot: Option<&str>) -> Result<Value> {
    let text = fs::read_to_string(root.join("manifest.json")).context("manifest.json")?;
    let data: Value = serde_json::from_str(&text).context("manifest.json is not JSON")?;
    let slot = match slot {
        Some(s) => s.to_string(),
        None => match data.get("slot") {
            Some(Value::String(s)) => s.clone(),
            _ => bail!("Unknown model slot"),
        },
    };
    let expected = compute(root, &slot)?;
    if !py::eq(&data, &expected) {
        bail!("Checkpoint digest or slot mismatch");
    }
    Ok(data)
}

/// Slot directory identity and top-level entry names and their `lstat().st_ctime_ns`.
pub fn signature(dir: &Path) -> std::io::Result<BTreeMap<String, i128>> {
    use std::os::unix::fs::MetadataExt;
    let mut out = BTreeMap::new();
    let meta = fs::metadata(dir)?;
    // Neither key can be a directory entry.
    out.insert(".".into(), meta.dev().into());
    out.insert("..".into(), meta.ino().into());
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let meta = fs::symlink_metadata(entry.path())?;
        let ns = i128::from(meta.ctime()) * 1_000_000_000 + i128::from(meta.ctime_nsec());
        out.insert(entry.file_name().to_string_lossy().into_owned(), ns);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn write_manifest(dir: &Path, slot: &str) {
        let data = compute(dir, slot).unwrap();
        fs::write(
            dir.join("manifest.json"),
            serde_json::to_string_pretty(&data).unwrap(),
        )
        .unwrap();
    }

    fn slot_dir() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("model.json"), b"{\"a\": 1}").unwrap();
        fs::create_dir(dir.path().join("nested")).unwrap();
        fs::write(dir.path().join("nested/extra.txt"), b"hello").unwrap();
        write_manifest(dir.path(), "p4_style");
        dir
    }

    #[test]
    fn accepts_matching_manifest() {
        let dir = slot_dir();
        let data = verify(dir.path(), Some("p4_style")).unwrap();
        let sha = data["sha256"].as_object().unwrap();
        assert_eq!(
            sha.keys().collect::<Vec<_>>(),
            ["model.json", "nested/extra.txt"]
        );
        assert_eq!(
            sha["model.json"],
            "f9d86028c6e0d64e225186f96acb69338b2c59764df79162107f5c4bb34d1310"
        );
    }

    #[test]
    fn rejects_slot_mismatch_and_unknown_slots() {
        let dir = slot_dir();
        assert!(verify(dir.path(), Some("p3_pro_draft")).is_err());
        assert!(compute(dir.path(), "nope").is_err());
    }

    #[test]
    fn rejects_tampered_digest() {
        let dir = slot_dir();
        fs::write(dir.path().join("model.json"), b"{\"a\": 2}").unwrap();
        let error = verify(dir.path(), Some("p4_style")).unwrap_err();
        assert!(error.to_string().contains("mismatch"));
        let text = fs::read_to_string(dir.path().join("manifest.json")).unwrap();
        let mut data: Value = serde_json::from_str(&text).unwrap();
        data["sha256"]["model.json"] = Value::String("0".repeat(64));
        fs::write(dir.path().join("manifest.json"), data.to_string()).unwrap();
        assert!(verify(dir.path(), Some("p4_style")).is_err());
    }

    #[test]
    fn rejects_extra_files() {
        let dir = slot_dir();
        fs::write(dir.path().join("added.json"), b"{}").unwrap();
        assert!(verify(dir.path(), Some("p4_style")).is_err());
        fs::remove_file(dir.path().join("added.json")).unwrap();
        fs::write(dir.path().join("weights.bin"), b"{}").unwrap();
        assert!(
            verify(dir.path(), Some("p4_style"))
                .unwrap_err()
                .to_string()
                .contains("Unsupported")
        );
    }

    #[test]
    fn rejects_symlinks() {
        let dir = slot_dir();
        std::os::unix::fs::symlink(dir.path().join("model.json"), dir.path().join("link.json"))
            .unwrap();
        assert!(
            verify(dir.path(), Some("p4_style"))
                .unwrap_err()
                .to_string()
                .contains("Linked")
        );
        fs::remove_file(dir.path().join("link.json")).unwrap();
        let other = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(other.path(), dir.path().join("linked_dir")).unwrap();
        assert!(
            verify(dir.path(), Some("p4_style"))
                .unwrap_err()
                .to_string()
                .contains("Linked")
        );
    }

    #[test]
    fn rejects_pickle_and_empty() {
        let dir = slot_dir();
        let mut file = fs::File::create(dir.path().join("evil.json")).unwrap();
        file.write_all(&[0x80, 0x04, 0x95]).unwrap();
        drop(file);
        write_manifest_unchecked(dir.path());
        assert!(
            verify(dir.path(), Some("p4_style"))
                .unwrap_err()
                .to_string()
                .contains("Pickle")
        );
        let empty = tempfile::tempdir().unwrap();
        fs::write(empty.path().join("manifest.json"), b"{}").unwrap();
        assert!(
            compute(empty.path(), "p4_style")
                .unwrap_err()
                .to_string()
                .contains("Missing")
        );
    }

    fn write_manifest_unchecked(dir: &Path) {
        fs::write(dir.join("manifest.json"), b"{\"version\": 1}").unwrap();
    }

    #[test]
    fn rejects_object_npz() {
        let dir = tempfile::tempdir().unwrap();
        npz::tests::write_npz(
            &dir.path().join("w.npz"),
            &[("a", "|O", vec![1], vec![0u8; 8])],
        );
        assert!(compute(dir.path(), "c4_draft").is_err());
        let ok = tempfile::tempdir().unwrap();
        npz::tests::write_npz(
            &ok.path().join("w.npz"),
            &[("a", "<f4", vec![2], vec![0u8; 8])],
        );
        assert!(compute(ok.path(), "c4_draft").is_ok());
        npz::tests::write_npz(
            &ok.path().join("short.npz"),
            &[("a", "<f4", vec![3], vec![0u8; 8])],
        );
        assert!(compute(ok.path(), "c4_draft").is_err());
    }

    #[test]
    fn suffix_matches_purepath() {
        assert_eq!(suffix("a.json"), ".json");
        assert_eq!(suffix(".json"), "");
        assert_eq!(suffix("a.tar.npz"), ".npz");
        assert_eq!(suffix("a."), "");
        assert_eq!(suffix("noext"), "");
    }

    #[test]
    fn signature_tracks_slot_target_even_with_identical_files() {
        let root = tempfile::tempdir().unwrap();
        let a = root.path().join("a");
        let b = root.path().join("b");
        let slot = root.path().join("slot");
        fs::create_dir(&a).unwrap();
        fs::create_dir(&b).unwrap();
        fs::write(a.join("model.json"), b"{}").unwrap();
        fs::hard_link(a.join("model.json"), b.join("model.json")).unwrap();
        std::os::unix::fs::symlink(&a, &slot).unwrap();
        let before = signature(&slot).unwrap();
        fs::remove_file(&slot).unwrap();
        std::os::unix::fs::symlink(&b, &slot).unwrap();
        assert_ne!(before, signature(&slot).unwrap());
    }

    #[test]
    fn signature_tracks_changes() {
        let dir = slot_dir();
        let before = signature(dir.path()).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(dir.path().join("model.json"), b"{\"a\": 1}").unwrap();
        assert_ne!(before, signature(dir.path()).unwrap());
    }
}
