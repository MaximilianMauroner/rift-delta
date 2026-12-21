//! Fast parallel Parquet partitioner for C3 decisions (`--partition`).
//!
//! `rift-ml-choices --partition --in FILE --out-dir DIR [--threads N]`
//!
//! Reads `c3_decisions.parquet` row groups in parallel via Rayon, splits each batch
//! by `(role, kind, slot)` using `arrow::compute::take`, and writes one Snappy
//! Parquet file per shard plus `manifest.json` in `DIR`.

use std::collections::HashMap;
use std::fs::File;
use std::path::Path;
use std::sync::Mutex;

use anyhow::{Context, Result};
use arrow::array::UInt32Array;
use arrow::compute::take_record_batch;
use arrow::datatypes::SchemaRef;
use arrow::record_batch::RecordBatch;
use parquet::arrow::ArrowWriter;
use parquet::arrow::arrow_reader::{
    ArrowReaderMetadata, ArrowReaderOptions, ParquetRecordBatchReaderBuilder,
};
use parquet::basic::Compression;
use parquet::file::properties::{EnabledStatistics, WriterProperties};
use rayon::prelude::*;
use serde_json::{Value, json};

type ShardKey = (String, String, i64);

struct ShardState {
    path_name: String,
    rows: usize,
    writer: ArrowWriter<File>,
    pending: Vec<RecordBatch>,
    pending_bytes: usize,
}

impl ShardState {
    fn create(dir: &Path, idx: usize, schema: SchemaRef) -> Result<Self> {
        let path_name = format!("part-{idx}.parquet");
        let props = WriterProperties::builder()
            .set_compression(Compression::SNAPPY)
            .set_dictionary_enabled(false)
            .set_statistics_enabled(EnabledStatistics::None)
            .set_max_row_group_size(65536)
            .build();
        let writer =
            ArrowWriter::try_new(File::create(dir.join(&path_name))?, schema, Some(props))?;
        Ok(Self {
            path_name,
            rows: 0,
            writer,
            pending: Vec::new(),
            pending_bytes: 0,
        })
    }

    fn push(&mut self, batch: RecordBatch) -> Result<()> {
        self.rows += batch.num_rows();
        self.pending_bytes += batch.get_array_memory_size();
        self.pending.push(batch);
        if self.pending_bytes >= 8 * 1024 * 1024 || self.pending.len() >= 32 {
            self.flush()?;
        }
        Ok(())
    }

    fn flush(&mut self) -> Result<()> {
        if self.pending.is_empty() {
            return Ok(());
        }
        let schema = self.pending[0].schema();
        let combined = arrow::compute::concat_batches(&schema, &self.pending)?;
        self.pending.clear();
        self.pending_bytes = 0;
        self.writer.write(&combined)?;
        Ok(())
    }

    fn close(mut self) -> Result<(String, usize)> {
        self.flush()?;
        self.writer.close()?;
        Ok((self.path_name, self.rows))
    }
}

fn split_batch_by_rks(batch: &RecordBatch) -> Result<Vec<(ShardKey, RecordBatch)>> {
    let n = batch.num_rows();
    if n == 0 {
        return Ok(Vec::new());
    }
    let c_role = batch
        .column_by_name("role")
        .context("missing column 'role'")?
        .as_any()
        .downcast_ref::<arrow::array::StringArray>()
        .context("column 'role' is not Utf8")?;
    let c_kind = batch
        .column_by_name("kind")
        .context("missing column 'kind'")?
        .as_any()
        .downcast_ref::<arrow::array::StringArray>()
        .context("column 'kind' is not Utf8")?;
    let c_slot = batch
        .column_by_name("slot")
        .context("missing column 'slot'")?
        .as_any()
        .downcast_ref::<arrow::array::Int64Array>()
        .context("column 'slot' is not Int64")?;

    // Group row indices by (role, kind, slot) preserving encounter order.
    let mut key_to_id: HashMap<(&str, &str, i64), usize> = HashMap::new();
    let mut keys: Vec<ShardKey> = Vec::new();
    let mut groups: Vec<Vec<u32>> = Vec::new();
    for i in 0..n {
        let k_ref = (c_role.value(i), c_kind.value(i), c_slot.value(i));
        let gid = match key_to_id.get(&k_ref) {
            Some(&id) => id,
            None => {
                let id = keys.len();
                key_to_id.insert(k_ref, id);
                keys.push((k_ref.0.to_owned(), k_ref.1.to_owned(), k_ref.2));
                groups.push(Vec::new());
                id
            }
        };
        groups[gid].push(i as u32);
    }

    let mut out = Vec::with_capacity(keys.len());
    for (key, idxs) in keys.into_iter().zip(groups) {
        let idx_arr = UInt32Array::from(idxs);
        let sub = take_record_batch(batch, &idx_arr)?;
        out.push((key, sub));
    }
    Ok(out)
}

pub fn run_partition(input: &Path, out_dir: &Path, threads: usize) -> Result<()> {
    std::fs::create_dir_all(out_dir)?;
    for entry in std::fs::read_dir(out_dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with("part-") && name.ends_with(".parquet") {
            let _ = std::fs::remove_file(entry.path());
        }
    }
    let meta = ArrowReaderMetadata::load(
        &File::open(input).with_context(|| format!("open {}", input.display()))?,
        ArrowReaderOptions::new(),
    )?;
    let schema = meta.schema().clone();
    let n_rg = meta.metadata().num_row_groups();

    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(threads.max(1))
        .build()?;

    let shards: Mutex<HashMap<ShardKey, Mutex<ShardState>>> = Mutex::new(HashMap::new());
    let next_id: Mutex<usize> = Mutex::new(0);

    // Process row groups in bounded chunks to keep peak RAM low (~1-2 GB) while saturating CPU.
    let chunk = (threads.max(1) * 2).min(16);
    for rg0 in (0..n_rg).step_by(chunk) {
        let rg1 = (rg0 + chunk).min(n_rg);
        // Decode & split row groups in parallel across threads.
        let split_groups: Result<Vec<Vec<(ShardKey, RecordBatch)>>> = pool.install(|| {
            (rg0..rg1)
                .into_par_iter()
                .map(|rg| {
                    let file = File::open(input)?;
                    let reader =
                        ParquetRecordBatchReaderBuilder::new_with_metadata(file, meta.clone())
                            .with_row_groups(vec![rg])
                            .with_batch_size(131072)
                            .build()?;
                    let mut rg_out = Vec::new();
                    for batch in reader {
                        let batch = batch?;
                        rg_out.extend(split_batch_by_rks(&batch)?);
                    }
                    Ok(rg_out)
                })
                .collect()
        });
        let split_groups = split_groups?;

        // Regroup by shard key (preserving exact row-group order!) then write shards in parallel!
        let mut by_key: HashMap<ShardKey, Vec<RecordBatch>> = HashMap::new();
        for rg_items in split_groups {
            for (k, b) in rg_items {
                by_key.entry(k).or_default().push(b);
            }
        }
        // Ensure every key has an initialized writer in deterministic sorted order.
        {
            let mut map = shards.lock().unwrap();
            let mut nid = next_id.lock().unwrap();
            let mut sorted_keys: Vec<&ShardKey> = by_key.keys().collect();
            sorted_keys.sort();
            for k in sorted_keys {
                if !map.contains_key(k) {
                    let st = ShardState::create(out_dir, *nid, schema.clone())?;
                    *nid += 1;
                    map.insert(k.clone(), Mutex::new(st));
                }
            }
        }
        // Write to distinct shards concurrently via Rayon!
        let write_items: Vec<(ShardKey, Vec<RecordBatch>)> = by_key.into_iter().collect();
        let map = shards.lock().unwrap();
        let write_res: Result<()> = pool.install(|| {
            write_items.into_par_iter().try_for_each(|(k, batches)| {
                let mut st = map[&k].lock().unwrap();
                for b in batches {
                    st.push(b)?;
                }
                Ok(())
            })
        });
        write_res?;
    }

    // Close all writers in parallel.
    let all_shards: Vec<(ShardKey, ShardState)> = shards
        .into_inner()
        .unwrap()
        .into_iter()
        .map(|(k, m)| (k, m.into_inner().unwrap()))
        .collect();
    let closed: Result<Vec<(ShardKey, String, usize)>> = pool.install(|| {
        all_shards
            .into_par_iter()
            .map(|(k, st)| {
                let (name, rows) = st.close()?;
                Ok((k, name, rows))
            })
            .collect()
    });
    let mut closed = closed?;
    closed.sort_by(|a, b| a.0.cmp(&b.0));
    let mut manifest_entries: Vec<Value> = Vec::new();
    for ((role, kind, slot), file_name, rows) in closed {
        manifest_entries.push(json!({
            "role": role,
            "kind": kind,
            "slot": slot,
            "file": file_name,
            "rows": rows,
        }));
    }
    std::fs::write(
        out_dir.join("manifest.json"),
        serde_json::to_vec(&manifest_entries)?,
    )?;
    Ok(())
}
