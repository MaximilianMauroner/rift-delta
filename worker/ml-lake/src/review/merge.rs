//! Bound the number of open partitions without replaying old game timelines.
//! Concatenate compressed Parquet row groups in partition order. A match belongs
//! to exactly one partition. Its row order and values are unchanged. Only the
//! full --compact rebuild imposes global chronological order on timeline rows.

use std::fs::{File, rename};
use std::path::Path;
use std::sync::Arc;

use anyhow::{Result, ensure};
use parquet::column::writer::ColumnCloseResult;
use parquet::file::metadata::{PageIndexPolicy, ParquetMetaDataReader};
use parquet::file::properties::WriterProperties;
use parquet::file::writer::SerializedFileWriter;

pub(super) fn concatenate(
    root: &Path,
    staged: &Path,
    parts: &[String],
    name: &str,
    rows: usize,
) -> Result<()> {
    let output = staged.join(format!(".merged-{name}"));
    let mut writer = None;
    let mut copied = 0usize;
    for part in parts {
        let path = if part == "self" {
            staged.join(name)
        } else {
            root.join("generations").join(part).join(name)
        };
        let file = File::open(path)?;
        let metadata = ParquetMetaDataReader::new()
            .with_page_index_policy(PageIndexPolicy::Optional)
            .parse_and_finish(&file)?;
        let info = metadata.file_metadata();
        if writer.is_none() {
            let props = WriterProperties::builder()
                .set_key_value_metadata(info.key_value_metadata().cloned())
                .build();
            writer = Some(SerializedFileWriter::new(
                File::create_new(&output)?,
                info.schema_descr().root_schema_ptr(),
                Arc::new(props),
            )?);
        }
        let target = writer.as_mut().unwrap();
        for (i, group) in metadata.row_groups().iter().enumerate() {
            let mut out = target.next_row_group()?;
            for (j, column) in group.columns().iter().enumerate() {
                // append_column copies encoded pages and remaps page offsets.
                // All inputs were produced by our writer without bloom filters.
                out.append_column(
                    &file,
                    ColumnCloseResult {
                        bytes_written: column.compressed_size().try_into()?,
                        rows_written: group.num_rows().try_into()?,
                        metadata: column.clone(),
                        bloom_filter: None,
                        column_index: metadata
                            .column_index()
                            .and_then(|v| v.get(i)?.get(j))
                            .cloned(),
                        offset_index: metadata
                            .offset_index()
                            .and_then(|v| v.get(i)?.get(j))
                            .cloned(),
                    },
                )?;
            }
            copied += usize::try_from(out.close()?.num_rows())?;
        }
    }
    ensure!(copied == rows, "partition row count mismatch in {name}");
    writer.expect("partitions end in self").close()?;
    // Only the private staging directory is changed. All old snapshots are
    // still valid, including for inflight requests and rollbacks.
    rename(output, staged.join(name))?;
    Ok(())
}
