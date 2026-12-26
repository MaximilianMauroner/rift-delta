//! Optional cold-start index for a fixed, local lake (including its original
//! out-of-fold predictions). The digest in the configured receipt path is the
//! trust anchor. Never use a fixed index for a changing review generation.

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

use anyhow::{Context, Result, ensure};
use arrow::array::{Array, AsArray, BinaryArray, Float64Array, RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema};
use parquet::arrow::ProjectionMask;
use parquet::arrow::arrow_reader::{
    ArrowReaderMetadata, ArrowReaderOptions, ParquetRecordBatchReaderBuilder,
};
use rayon::prelude::*;
use rift_ml_encode::form::FormRow;
use rift_ml_lake::checksum::{Sha256, sha256_reader};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{MatchIndex, Source, Table, Timeline, column, read_probabilities};
use crate::app::Config;
use crate::generation::{
    FileProof, OOF_FILE, Pinned, TABLE_FILES, Unproven, is_digest, sha256_hex,
};
use crate::manifest::MODEL_SLOTS;

const DATA: &str = "locations.parquet";
// 2: tables are identified by their block digests alone, without a second,
// whole-file digest that nothing compared.
const VERSION: u32 = 2;
const GROUP: usize = 256;
const RECEIPT_LIMIT: u64 = 64 << 20;
type Spans = Vec<(usize, usize, usize)>;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Receipt {
    version: u32,
    release: String,
    sources: [FileProof; 4],
    oof: Option<String>,
    index: String,
    matches: usize,
    patches: Vec<String>,
}

pub(super) struct Fixed {
    forms: Table,
    oof_path: PathBuf,
    oof: Option<Arc<Pinned>>,
}

impl Fixed {
    pub(super) fn intact(&self) -> bool {
        self.forms.source.intact()
            && match &self.oof {
                Some(file) => file.still_linked(),
                None => absent(&self.oof_path),
            }
    }

    pub(super) fn form(&self, mid: &str) -> Result<Vec<FormRow>> {
        let rows = self.forms.batches(mid)?;
        ensure!(
            rows.len() == 1 && rows[0].num_rows() == 1,
            "missing indexed form"
        );
        ensure!(
            column(&rows[0], "match_id")?.as_string::<i32>().value(0) == mid,
            "wrong indexed form"
        );
        decode_form(&rows[0], 0)
    }
}

fn decode_form(batch: &RecordBatch, i: usize) -> Result<Vec<FormRow>> {
    let rows: Vec<FormRow> =
        serde_json::from_slice(column(batch, "form")?.as_binary::<i32>().value(i))?;
    ensure!(rows.len() == 10, "incomplete indexed form");
    Ok(rows)
}

fn absent(path: &Path) -> bool {
    fs::symlink_metadata(path).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
}

fn file_sha(path: &Path) -> Result<String> {
    ensure!(
        fs::symlink_metadata(path)?.is_file(),
        "not a regular index input"
    );
    Ok(sha256_reader(File::open(path)?)?)
}

pub(crate) fn release(config: &Config) -> Result<String> {
    let mut sha = Sha256::default();
    for code in [
        include_str!("../../../Cargo.lock"),
        include_str!("../../../ml-lake/src/checksum.rs"),
        include_str!("../../../ml-encode/src/form.rs"),
        include_str!("../../../ml-encode/src/rows.rs"),
        include_str!("../lake.rs"),
        include_str!("../generation.rs"),
        include_str!("indexed.rs"),
    ] {
        sha.update(Sha256::digest(code));
    }
    for slot in MODEL_SLOTS {
        sha.update(Sha256::digest(fs::read(
            config.root.join(slot).join("manifest.json"),
        )?));
    }
    let bytes = fs::read(config.catalog.join("index.json"))?;
    sha.update(Sha256::digest(&bytes));
    let index: Value = serde_json::from_slice(&bytes)?;
    for item in index["patches"]
        .as_array()
        .context("missing catalog patches")?
    {
        let patch = item.as_str().context("invalid catalog patch")?;
        ensure!(
            patch
                .split('.')
                .all(|v| !v.is_empty() && v.bytes().all(|c| c.is_ascii_digit())),
            "invalid catalog patch"
        );
        sha.update(Sha256::digest(fs::read(
            config.catalog.join(format!("{patch}.json")),
        )?));
    }
    Ok(sha.finish_hex())
}

fn schema() -> Arc<Schema> {
    Arc::new(Schema::new(vec![
        Field::new("match_id", DataType::Utf8, false),
        Field::new("locations", DataType::Binary, false),
        Field::new("with_history", DataType::Float64, true),
        Field::new("form", DataType::Binary, false),
    ]))
}

fn tables(index: &MatchIndex) -> [&Table; 4] {
    // Must match TABLE_FILES, including order.
    [
        &index.matches,
        &index.timelines[0].frames,
        &index.timelines[0].events,
        &index.history,
    ]
}

fn encode(
    path: &Path,
    index: &MatchIndex,
    probabilities: &HashMap<String, f64>,
    forms: &HashMap<String, Vec<FormRow>>,
) -> Result<()> {
    let mut ids: Vec<_> = index.matches.slices.keys().collect();
    ids.sort_unstable();
    ensure!(
        !ids.is_empty() && forms.len() == ids.len(),
        "incomplete index input"
    );
    let tables = tables(index);
    let mut writer = rift_ml_lake::out::writer(path, schema())?;
    for super_group in ids.chunks(GROUP * 64) {
        let encoded: Vec<(&[&String], Vec<Vec<u8>>, Vec<Option<f64>>, Vec<Vec<u8>>)> = super_group
            .par_chunks(GROUP)
            .map(|group| {
                let mut spans = Vec::with_capacity(group.len());
                let mut probs = Vec::with_capacity(group.len());
                let mut players = Vec::with_capacity(group.len());
                for &mid in group {
                    let positions =
                        tables.map(|t| t.slices.get(mid).map_or(&[][..], Vec::as_slice));
                    spans.push(serde_json::to_vec(&positions)?);
                    probs.push(probabilities.get(mid).copied());
                    players.push(serde_json::to_vec(forms.get(mid).context("missing form")?)?);
                }
                Ok((group, spans, probs, players))
            })
            .collect::<Result<Vec<_>>>()?;
        for (group, spans, probs, players) in encoded {
            let batch = RecordBatch::try_new(
                schema(),
                vec![
                    Arc::new(StringArray::from_iter_values(
                        group.iter().map(|id| id.as_str()),
                    )),
                    Arc::new(BinaryArray::from_iter_values(&spans)),
                    Arc::new(Float64Array::from_iter(probs)),
                    Arc::new(BinaryArray::from_iter_values(&players)),
                ],
            )?;
            writer.write(&batch)?;
            writer.flush()?;
        }
    }
    writer.close()?;
    File::open(path)?.sync_all()?;
    Ok(())
}

fn empty_table(file: Arc<Pinned>, count: usize) -> Result<Table> {
    let source = Source::Verified(file);
    let metadata = ArrowReaderMetadata::load(&source.open()?, ArrowReaderOptions::new())?;
    Ok(Table {
        source,
        metadata,
        slices: HashMap::with_capacity(count),
    })
}

fn fill_table(table: &mut Table, mid: &str, spans: Spans) -> Result<()> {
    for &(group, start, n) in &spans {
        let rows = table
            .metadata
            .metadata()
            .row_groups()
            .get(group)
            .context("missing row group")?
            .num_rows();
        ensure!(
            n > 0 && start.checked_add(n).is_some_and(|end| end <= rows as usize),
            "review index outside row group"
        );
    }
    if !spans.is_empty() {
        ensure!(
            table.slices.insert(mid.to_owned(), spans).is_none(),
            "duplicate indexed game"
        );
    }
    Ok(())
}

// The cold reader loads only locations and probabilities. Preparation also
// decodes and checks every player's form before publishing a receipt.
fn restore(
    lake: &Path,
    root: &Path,
    receipt: Receipt,
    binding: &str,
    verify: Option<&HashMap<String, Vec<FormRow>>>,
) -> Result<(MatchIndex, HashMap<String, f64>)> {
    ensure!(
        receipt.version == VERSION && receipt.release == binding,
        "incompatible review index release"
    );
    let oof_path = lake.parent().context("missing lake parent")?.join(OOF_FILE);
    let oof = match receipt.oof {
        Some(sha) => Some(Pinned::open(&oof_path, &sha, None)?),
        None => {
            ensure!(absent(&oof_path), "unexpected out-of-fold probabilities");
            None
        }
    };
    let data = Pinned::open(&root.join(DATA), &receipt.index, None)?;
    let count = receipt.matches;
    let mut forms = empty_table(data, count)?;
    ensure!(
        forms.metadata.schema() == &schema() && count > 0 && forms.rows() == count as u64,
        "invalid index schema or row count"
    );
    let mut sources = TABLE_FILES
        .into_iter()
        .zip(receipt.sources)
        .map(|(name, proof)| empty_table(proof.pin(&lake.join(name))?, count))
        .collect::<Result<Vec<_>>>()?;
    let mut probabilities = if oof.is_some() {
        HashMap::with_capacity(count)
    } else {
        HashMap::new()
    };
    let schema = forms.metadata.metadata().file_metadata().schema_descr_ptr();
    let num_row_groups = forms.metadata.metadata().num_row_groups();
    let has_oof = oof.is_some();
    let rgs: Vec<usize> = (0..num_row_groups).collect();
    let chunk_size = num_row_groups
        .div_ceil(rayon::current_num_threads().max(1))
        .max(1);
    type DecodedRow = (String, [Spans; 4], (usize, usize, usize), Option<f64>);
    let decoded_chunks: Vec<Vec<DecodedRow>> = rgs
        .par_chunks(chunk_size)
        .map(|rg_slice| -> Result<Vec<DecodedRow>> {
            let mut reader = ParquetRecordBatchReaderBuilder::new_with_metadata(
                forms.source.open()?,
                forms.metadata.clone(),
            )
            .with_row_groups(rg_slice.to_vec())
            .with_batch_size(GROUP);
            if verify.is_none() {
                reader = reader.with_projection(ProjectionMask::roots(&schema, [0, 1, 2]));
            }
            let total_rows: usize = rg_slice
                .iter()
                .map(|&g| forms.metadata.metadata().row_group(g).num_rows() as usize)
                .sum();
            let mut out = Vec::with_capacity(total_rows);
            let mut rg_pos = 0usize;
            let mut offset = 0usize;
            let mut rg_len = rg_slice.first().map_or(0, |&g| {
                forms.metadata.metadata().row_group(g).num_rows() as usize
            });
            for batch in reader.build()? {
                let batch = batch?;
                let ids = column(&batch, "match_id")?.as_string::<i32>();
                let locations = column(&batch, "locations")?.as_binary::<i32>();
                let probs =
                    column(&batch, "with_history")?.as_primitive::<arrow::datatypes::Float64Type>();
                for i in 0..batch.num_rows() {
                    while rg_pos < rg_slice.len() && offset >= rg_len {
                        rg_pos += 1;
                        offset = 0;
                        if rg_pos < rg_slice.len() {
                            rg_len = forms
                                .metadata
                                .metadata()
                                .row_group(rg_slice[rg_pos])
                                .num_rows() as usize;
                        }
                    }
                    let mid = ids.value(i);
                    ensure!(!mid.is_empty(), "empty match id");
                    let spans: [Spans; 4] = serde_json::from_slice(locations.value(i))?;
                    let prob = if probs.is_valid(i) {
                        let p = probs.value(i);
                        ensure!(
                            has_oof && (0.0..=1.0).contains(&p),
                            "invalid indexed probability"
                        );
                        Some(p)
                    } else {
                        None
                    };
                    if let Some(expected) = verify {
                        ensure!(
                            expected.get(mid) == Some(&decode_form(&batch, i)?),
                            "indexed form mismatch"
                        );
                    }
                    out.push((mid.to_owned(), spans, (rg_slice[rg_pos], offset, 1), prob));
                    offset += 1;
                }
            }
            Ok(out)
        })
        .collect::<Result<Vec<_>>>()?;
    for chunk in decoded_chunks {
        for (mid, spans, form_loc, prob) in chunk {
            for (table, spans) in sources.iter_mut().zip(spans) {
                fill_table(table, &mid, spans)?;
            }
            ensure!(
                sources[0].count(&mid) == 1 && sources[3].count(&mid) == 10,
                "incomplete game index"
            );
            fill_table(&mut forms, &mid, vec![form_loc])?;
            if let Some(p) = prob {
                probabilities.insert(mid, p);
            }
        }
    }
    ensure!(forms.slices.len() == count, "incomplete indexed matches");
    for table in &sources {
        let rows = table
            .slices
            .values()
            .flatten()
            .map(|(_, _, n)| *n as u64)
            .sum::<u64>();
        ensure!(table.rows() == rows, "incomplete table index");
    }
    let [matches, frames, events, history]: [Table; 4] = sources
        .try_into()
        .map_err(|_| anyhow::anyhow!("expected four tables"))?;
    let index = MatchIndex {
        matches,
        history,
        timelines: vec![Arc::new(Timeline { frames, events })],
        by_match: HashMap::new(),
        patches: receipt.patches,
        all_forms: OnceLock::new(),
        form_init: Mutex::new(()),
        fixed: Some(Fixed {
            forms,
            oof_path,
            oof,
        }),
    };
    ensure!(index.intact(), "indexed sources changed while restoring");
    Ok((index, probabilities))
}

pub(crate) fn open(
    lake: &Path,
    receipt: &Path,
    binding: &str,
) -> Result<(MatchIndex, HashMap<String, f64>)> {
    let digest = receipt
        .file_stem()
        .and_then(|v| v.to_str())
        .filter(|v| is_digest(v))
        .context("RIFT_REVIEW_INDEX must name a digest-pinned receipt")?;
    let root = receipt.parent().context("missing index directory")?;
    ensure!(
        receipt.is_absolute()
            && fs::symlink_metadata(root)?.is_dir()
            && fs::symlink_metadata(receipt)?.is_file(),
        "invalid review index location"
    );
    let file = File::open(receipt)?;
    let size = file.metadata()?.len();
    ensure!(size < RECEIPT_LIMIT, "review index receipt too large");
    let mut raw = Vec::with_capacity(size as usize);
    file.take(size + 1).read_to_end(&mut raw)?;
    ensure!(
        raw.len() as u64 == size && sha256_hex(&raw) == digest,
        "review index receipt digest mismatch"
    );
    restore(lake, root, serde_json::from_slice(&raw)?, binding, None)
}

/// Write once to a new private directory. No source path or existing release is modified.
pub(crate) fn prepare(
    config: &Config,
    root: &Path,
    binding: String,
    check_patches: impl FnOnce(&[String]) -> Result<()>,
) -> Result<Value> {
    let begin = Instant::now();
    ensure!(root.is_absolute(), "an absolute output path is required");
    fs::create_dir(root).context("use a new directory for the fixed review index")?;
    let lake = &config.lake;
    let oof = lake.parent().context("missing lake parent")?.join(OOF_FILE);
    let path = root.join(DATA);
    // Open every table before the scan reads any of them. The stamps taken here must
    // still hold when `restore` pins the files, so both passes saw the same content.
    let mut files = Vec::with_capacity(TABLE_FILES.len());
    for name in TABLE_FILES {
        files.push(Unproven::open(&lake.join(name))?);
    }
    let files: [Unproven; 4] = files
        .try_into()
        .map_err(|_| anyhow::anyhow!("expected four tables"))?;
    let workers = std::thread::available_parallelism().map_or(1, |n| n.get());
    // Hashing needs nothing from the index, so the index is built and written beside it.
    let (sources, hashed, digest, index, probs, forms, scanned, encoded) =
        std::thread::scope(|s| {
            let table_handle =
                s.spawn(move || FileProof::capture(files, workers).map(|p| (p, begin.elapsed())));
            let oof_handle = s.spawn(|| (!absent(&oof)).then(|| file_sha(&oof)).transpose());
            let probs_handle = s.spawn(|| {
                if !absent(&oof) {
                    read_probabilities(&oof)
                } else {
                    Ok(HashMap::new())
                }
            });
            let index = MatchIndex::build(lake)?;
            check_patches(index.patches())?;
            let forms = index.compute_all_forms()?;
            let probs = probs_handle
                .join()
                .map_err(|_| anyhow::anyhow!("oof read thread panicked"))??;
            let scanned = begin.elapsed();
            encode(&path, &index, &probs, &forms)?;
            let encoded = begin.elapsed();
            let digest = oof_handle
                .join()
                .map_err(|_| anyhow::anyhow!("oof hash thread panicked"))??;
            let (sources, hashed) = table_handle
                .join()
                .map_err(|_| anyhow::anyhow!("hash thread panicked"))??;
            Ok::<_, anyhow::Error>((
                sources, hashed, digest, index, probs, forms, scanned, encoded,
            ))
        })?;
    let receipt = Receipt {
        version: VERSION,
        release: binding.clone(),
        sources,
        oof: digest,
        index: file_sha(&path)?,
        matches: forms.len(),
        patches: index.patches.clone(),
    };
    let bytes = serde_json::to_vec(&receipt)?;
    ensure!(
        (bytes.len() as u64) < RECEIPT_LIMIT,
        "index receipt too large to reload"
    );
    let written = begin.elapsed();
    let (fresh, loaded) = restore(lake, root, receipt, &binding, Some(&forms))?;
    ensure!(
        loaded == probs && fresh.patches == index.patches && release(config)? == binding,
        "indexed release or probabilities differ"
    );
    for (old, new) in tables(&index).into_iter().zip(tables(&fresh)) {
        ensure!(old.slices == new.slices, "indexed locations differ");
    }
    let sha = sha256_hex(&bytes);
    let mut file = File::create_new(root.join(format!("{sha}.json")))?;
    file.write_all(&bytes)?;
    file.sync_all()?;
    File::open(root)?.sync_all()?;
    File::open(root.parent().context("missing parent")?)?.sync_all()?;
    Ok(json!({
        "version": VERSION, "receipt": sha, "matches": forms.len(), "players": forms.len() * 10,
        "oof": probs.len(), "bytes": fs::metadata(path)?.len() + bytes.len() as u64,
        // Hashing overlaps the scan and the write, so these do not add up to the total.
        "hashSec": hashed.as_secs_f64(), "scanSec": scanned.as_secs_f64(),
        "writeSec": (encoded - scanned).as_secs_f64(), "verifySec": (begin.elapsed() - written).as_secs_f64(),
        "totalSec": begin.elapsed().as_secs_f64()
    }))
}
