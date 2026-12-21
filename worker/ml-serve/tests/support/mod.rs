//! Both integration tests must resolve a selected release on the current host.

use std::path::{Path, PathBuf};

pub fn worktree() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

pub fn artifacts() -> PathBuf {
    std::env::var_os("RIFT_TEST_ARTIFACTS")
        .map(PathBuf::from)
        .unwrap_or_else(|| worktree().join(".agents/artifacts"))
}

pub fn models(default: &str) -> PathBuf {
    std::env::var_os("RIFT_TEST_MODELS_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| artifacts().join(default))
}

pub fn skip(reason: &str) {
    assert!(
        std::env::var_os("RIFT_TEST_REQUIRE_RETAINED").as_deref() != Some("1".as_ref()),
        "required retained test cannot run: {reason}"
    );
    eprintln!("skipped: {reason}");
}
