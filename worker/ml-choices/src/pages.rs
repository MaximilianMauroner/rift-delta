//! Direct access to one byte column, page by page.
//!
//! The parquet crate starts a new streaming zstd decoder for every page and copies the
//! output in 8 KiB steps. Here one context decompresses each page in a single call, and
//! values borrow the page instead of being copied into an Arrow array.

use std::fs::File;
use std::sync::Arc;

use anyhow::{Result, bail};
use parquet::basic::{Compression, Type};
use parquet::column::page::{Page, PageMetadata, PageReader};
use parquet::column::reader::ColumnReaderImpl;
use parquet::data_type::ByteArrayType;
use parquet::errors::Result as PageResult;
use parquet::file::metadata::ParquetMetaData;
use parquet::file::serialized_reader::SerializedPageReader;

/// Room for a page: the writer's 1 MiB target plus the rows that crossed it.
const PAGE_BYTES: usize = 4 << 20;

struct ZstdPages {
    /// Yields pages still compressed.
    inner: SerializedPageReader<File>,
    zstd: zstd::bulk::Decompressor<'static>,
    room: usize,
}

impl ZstdPages {
    /// `buf` with everything after the first `plain` bytes decompressed.
    fn inflate(&mut self, buf: &[u8], plain: usize) -> PageResult<Vec<u8>> {
        let (head, body) = buf
            .split_at_checked(plain)
            .ok_or_else(|| parquet::errors::ParquetError::EOF("page levels".into()))?;
        let mut out = Vec::with_capacity(self.room);
        if head.is_empty() && self.zstd.decompress_to_buffer(body, &mut out).is_ok() {
            return Ok(out);
        }
        // A larger page, or a damaged one, which this reports.
        out.clear();
        out.extend_from_slice(head);
        if !body.is_empty() {
            zstd::stream::copy_decode(body, &mut out)?;
        }
        self.room = self.room.max(2 * out.len());
        Ok(out)
    }
}

impl Iterator for ZstdPages {
    type Item = PageResult<Page>;

    fn next(&mut self) -> Option<Self::Item> {
        self.get_next_page().transpose()
    }
}

impl PageReader for ZstdPages {
    fn get_next_page(&mut self) -> PageResult<Option<Page>> {
        let Some(mut page) = self.inner.get_next_page()? else {
            return Ok(None);
        };
        match &mut page {
            Page::DataPage { buf, .. } | Page::DictionaryPage { buf, .. } => {
                *buf = self.inflate(buf, 0)?.into();
            }
            Page::DataPageV2 {
                buf,
                def_levels_byte_len,
                rep_levels_byte_len,
                is_compressed,
                ..
            } => {
                if *is_compressed {
                    let levels = *def_levels_byte_len + *rep_levels_byte_len;
                    *buf = self.inflate(buf, levels as usize)?.into();
                    *is_compressed = false;
                }
            }
        }
        Ok(Some(page))
    }

    fn peek_next_page(&mut self) -> PageResult<Option<PageMetadata>> {
        self.inner.peek_next_page()
    }

    fn skip_next_page(&mut self) -> PageResult<()> {
        self.inner.skip_next_page()
    }

    fn at_record_boundary(&mut self) -> PageResult<bool> {
        self.inner.at_record_boundary()
    }
}

/// Reader over the flat byte column `name` in row group `rg`.
pub fn byte_column(
    file: File,
    meta: &ParquetMetaData,
    rg: usize,
    name: &str,
) -> Result<ColumnReaderImpl<ByteArrayType>> {
    let group = meta.row_group(rg);
    let Some(chunk) = group
        .columns()
        .iter()
        .find(|c| c.column_path().parts() == [name])
    else {
        bail!("missing column {name}");
    };
    let desc = chunk.column_descr_ptr();
    if desc.physical_type() != Type::BYTE_ARRAY {
        bail!("{name} is {}, expected bytes", desc.physical_type());
    }
    let rows = group.num_rows() as usize;
    let open = |chunk: &_| SerializedPageReader::new(Arc::new(file), chunk, rows, None);
    let pages: Box<dyn PageReader> = if matches!(chunk.compression(), Compression::ZSTD(_)) {
        let stored = chunk
            .clone()
            .into_builder()
            .set_compression(Compression::UNCOMPRESSED)
            .build()?;
        Box::new(ZstdPages {
            inner: open(&stored)?,
            zstd: zstd::bulk::Decompressor::new()?,
            room: PAGE_BYTES,
        })
    } else {
        Box::new(open(chunk)?)
    };
    Ok(ColumnReaderImpl::new(desc, pages))
}

#[cfg(test)]
mod tests {
    use super::*;
    use arrow::array::{ArrayRef, BinaryArray, RecordBatch};
    use parquet::arrow::ArrowWriter;
    use parquet::basic::ZstdLevel;
    use parquet::file::properties::{WriterProperties, WriterVersion};
    use parquet::file::reader::{FileReader, SerializedFileReader};

    /// Every third row, across codecs, page versions, encodings, nulls and oversized pages.
    #[test]
    fn selected_rows_match_what_was_written() {
        let rows: Vec<Option<Vec<u8>>> = (0..6000usize)
            .map(|i| match i % 7 {
                0 => None,
                1 => Some(Vec::new()),
                _ => Some(format!("{i}:").repeat(1 + i % 90).into_bytes()),
            })
            .chain([Some(vec![7; 2 * PAGE_BYTES]), Some(b"end".to_vec())])
            .collect();
        let path = std::env::temp_dir().join(format!("c3-pages-{}.parquet", std::process::id()));
        let zstd = Compression::ZSTD(ZstdLevel::default());
        for codec in [zstd, Compression::SNAPPY, Compression::UNCOMPRESSED] {
            for version in [WriterVersion::PARQUET_1_0, WriterVersion::PARQUET_2_0] {
                for dictionary in [true, false] {
                    let array: ArrayRef = Arc::new(BinaryArray::from_iter(rows.iter()));
                    let batch = RecordBatch::try_from_iter([("raw", array)]).unwrap();
                    let props = WriterProperties::builder()
                        .set_compression(codec)
                        .set_writer_version(version)
                        .set_dictionary_enabled(dictionary)
                        .set_data_page_size_limit(20_000)
                        .build();
                    let mut w = ArrowWriter::try_new(
                        File::create(&path).unwrap(),
                        batch.schema(),
                        Some(props),
                    )
                    .unwrap();
                    w.write(&batch).unwrap();
                    w.close().unwrap();
                    let file = SerializedFileReader::new(File::open(&path).unwrap()).unwrap();
                    let mut column =
                        byte_column(File::open(&path).unwrap(), file.metadata(), 0, "raw").unwrap();
                    for chunk in rows.chunks(3) {
                        let skip = chunk.len() - 1;
                        assert_eq!(column.skip_records(skip).unwrap(), skip);
                        let (mut levels, mut got) = (Vec::new(), Vec::new());
                        column
                            .read_records(1, Some(&mut levels), None, &mut got)
                            .unwrap();
                        assert_eq!(got.first().map(|v| v.data()), chunk[skip].as_deref());
                    }
                }
            }
        }
        std::fs::remove_file(&path).unwrap();
    }
}
