use super::s3;
use ranking_contracts::{Result, Utf16Json, canonical_json_value, sha256};
use ranking_raw_source::{Reference, decode_lossless_object, receipt_graph, validate_reference};
use reqwest::Method;
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// Validates the raw graph that Node checks before publication readiness.
/// The receipt determines membership; a declared publication list is insufficient.
pub(super) fn verify(bucket: &s3::Bucket, mut reference: Reference) -> Result<String> {
    let (value, receipt_proof) = read(bucket, &reference)?;
    let graph = receipt_graph(value).map_err(|_| "Raw source receipt is invalid")?;
    reference.compressed_bytes = receipt_proof["compressedBytes"].as_u64();
    let child_proofs = s3::map_bounded(&graph.references, s3::MEMBER_READ_CONCURRENCY, |child| {
        let (_, proof) = read(bucket, child)?;
        Ok(proof)
    })?;
    let mut verified_objects = Vec::with_capacity(1 + child_proofs.len());
    verified_objects.push(receipt_proof);
    verified_objects.extend(child_proofs);
    // The result is a descriptor, not a hashed identity object. Embed the already
    // validated canonical receipt directly without adding a parsing-depth limit.
    let key = canonical_json_value(&json!(full_key(bucket, &reference.key)));
    let reference = canonical_json_value(&json!(reference));
    let proofs = canonical_json_value(&json!(verified_objects));
    Ok(format!(
        "{{\"key\":{key},\"receipt\":{},\"reference\":{reference},\"verifiedObjects\":{proofs}}}",
        graph.receipt,
    ))
}

fn read(bucket: &s3::Bucket, reference: &Reference) -> Result<(Utf16Json, Value)> {
    // Validate the canonical namespace before issuing any bucket request.
    validate_reference(reference).map_err(|_| "Invalid raw object reference")?;
    let object = bucket.request(Method::GET, &reference.key, BTreeMap::new(), vec![])?;
    if object.status != 200 {
        return Err(format!(
            "Raw source graph read failed with HTTP {}",
            object.status
        ));
    }
    let header = |key: &str| object.headers.get(key).map(String::as_str);
    if object.body.is_empty()
        || header("content-length") != Some(object.body.len().to_string().as_str())
        || header("content-encoding") != Some("gzip")
        || header("x-amz-meta-sha256") != Some(reference.sha256.as_str())
        || header("x-amz-meta-semantic-bytes") != Some(reference.bytes.to_string().as_str())
        || header("x-amz-meta-encoding") != Some("gzip")
    {
        return Err("Raw source graph object metadata mismatch".into());
    }
    let value = decode_lossless_object(reference, &object.body)
        .map_err(|_| "Raw source graph object semantic integrity mismatch")?;
    let mut proof = json!({
        "key": full_key(bucket, &reference.key),
        "digest": reference.sha256,
        "bytes": object.body.len(),
        "compressedBytes": object.body.len(),
        "compressedSha256": sha256(&object.body),
    });
    // Promotion re-checks a verified object with a HEAD, so the proof carries its ETag,
    // as the Node verifier's does (scripts/incremental-state-storage.mjs).
    if !object.etag.is_empty() {
        proof["etag"] = json!(object.etag);
    }
    Ok((value, proof))
}

fn full_key(bucket: &s3::Bucket, key: &str) -> String {
    if bucket.prefix.is_empty() {
        key.into()
    } else {
        format!("{}/{key}", bucket.prefix)
    }
}
