//! `c3_decisions.parquet`: one row per decision in Python yield order.
//!
//! Flat `Decision` fields are columns in dataclass order; tuple fields are lists;
//! `history` is `list<struct<flat fields>>` (history rows never carry their own history).

use std::fs::File;
use std::path::Path;
use std::sync::Arc;

use anyhow::{Result, bail};
use arrow::array::{
    Array, ArrayRef, BooleanArray, Float64Array, Float64Builder, Int64Array, Int64Builder,
    ListArray, ListBuilder, RecordBatch, StringArray, StructArray,
};
use arrow::buffer::OffsetBuffer;
use arrow::datatypes::{DataType, Field, Fields, Schema, SchemaRef};
use parquet::arrow::ArrowWriter;
use parquet::basic::Compression;
use parquet::file::metadata::KeyValue;
use parquet::file::properties::{EnabledStatistics, WriterProperties};

use crate::replay::Decision;

fn flat_fields() -> Vec<Field> {
    let int = |n: &str| Field::new(n, DataType::Int64, false);
    let list = |n: &str, t: DataType| {
        Field::new(
            n,
            DataType::List(Arc::new(Field::new("item", t, true))),
            false,
        )
    };
    vec![
        Field::new("match", DataType::Utf8, false),
        Field::new("player", DataType::Utf8, false),
        int("champion"),
        Field::new("role", DataType::Utf8, false),
        int("opponent"),
        Field::new("patch", DataType::Utf8, false),
        int("win"),
        Field::new("kind", DataType::Utf8, false),
        list("action", DataType::Int64),
        int("slot"),
        int("ts"),
        int("available_gold"),
        int("inventory_gold"),
        int("component_gold"),
        Field::new("gold_exact", DataType::Boolean, false),
        list("inventory", DataType::Int64),
        int("kills"),
        int("plates"),
        int("monsters"),
        int("lead"),
        int("ahead"),
        Field::new("damage", DataType::Utf8, false),
        list("enemy", DataType::Float64),
        list("ally", DataType::Float64),
        Field::new("z0", DataType::Float64, false),
        Field::new("skill", DataType::Float64, false),
        int("ahead_gold"),
        Field::new("ahead_role", DataType::Utf8, false),
        Field::new("weight", DataType::Float64, false),
    ]
}

pub fn schema() -> SchemaRef {
    let mut fields = flat_fields();
    let item = Field::new("item", DataType::Struct(Fields::from(flat_fields())), true);
    fields.push(Field::new("history", DataType::List(Arc::new(item)), false));
    Arc::new(Schema::new(fields))
}

fn ints(rows: &[&Decision], f: impl Fn(&Decision) -> i64) -> ArrayRef {
    Arc::new(Int64Array::from_iter_values(rows.iter().map(|r| f(r))))
}

fn int_list(rows: &[&Decision], f: impl Fn(&Decision) -> &[i64]) -> ArrayRef {
    let mut b = ListBuilder::new(Int64Builder::new());
    for r in rows {
        b.values().append_slice(f(r));
        b.append(true);
    }
    Arc::new(b.finish())
}

fn float_list(rows: &[&Decision], f: impl Fn(&Decision) -> &[f64]) -> ArrayRef {
    let mut b = ListBuilder::new(Float64Builder::new());
    for r in rows {
        b.values().append_slice(f(r));
        b.append(true);
    }
    Arc::new(b.finish())
}

fn flat_columns(rows: &[&Decision]) -> Vec<ArrayRef> {
    let text = |f: fn(&Decision) -> &str| -> ArrayRef {
        Arc::new(StringArray::from_iter_values(rows.iter().map(|r| f(r))))
    };
    vec![
        text(|r| &r.match_id),
        text(|r| &r.player),
        ints(rows, |r| r.champion),
        text(|r| &r.role),
        ints(rows, |r| r.opponent),
        text(|r| &r.patch),
        ints(rows, |r| r.win),
        text(|r| r.kind),
        int_list(rows, |r| &r.action),
        ints(rows, |r| r.slot),
        ints(rows, |r| r.ts),
        ints(rows, |r| r.available_gold),
        ints(rows, |r| r.inventory_gold),
        ints(rows, |r| r.component_gold),
        Arc::new(BooleanArray::from(
            rows.iter().map(|r| r.gold_exact).collect::<Vec<_>>(),
        )),
        int_list(rows, |r| &r.inventory),
        ints(rows, |r| r.kills),
        ints(rows, |r| r.plates),
        ints(rows, |r| r.monsters),
        ints(rows, |r| r.lead),
        ints(rows, |r| r.ahead),
        text(|r| r.damage),
        float_list(rows, |r| &r.enemy),
        float_list(rows, |r| &r.ally),
        Arc::new(Float64Array::from_iter_values(rows.iter().map(|r| r.z0))),
        Arc::new(Float64Array::from_iter_values(rows.iter().map(|r| r.skill))),
        ints(rows, |r| r.ahead_gold),
        text(|r| &r.ahead_role),
        Arc::new(Float64Array::from_iter_values(
            rows.iter().map(|r| r.weight),
        )),
    ]
}

pub fn batch(rows: &[&Decision]) -> Result<RecordBatch> {
    let mut nested: Vec<&Decision> = Vec::new();
    let mut lengths = Vec::with_capacity(rows.len());
    for r in rows {
        for h in &r.history {
            if !h.history.is_empty() {
                bail!("nested history below {} at {}", r.match_id, r.ts);
            }
            nested.push(h);
        }
        lengths.push(r.history.len());
    }
    let structs = StructArray::try_new(Fields::from(flat_fields()), flat_columns(&nested), None)?;
    let item = Arc::new(Field::new("item", structs.data_type().clone(), true));
    let history = ListArray::try_new(
        item,
        OffsetBuffer::from_lengths(lengths),
        Arc::new(structs),
        None,
    )?;
    let mut columns = flat_columns(rows);
    columns.push(Arc::new(history));
    Ok(RecordBatch::try_new(schema(), columns)?)
}

pub struct Writer {
    inner: ArrowWriter<File>,
    pub rows: usize,
}

impl Writer {
    /// `label` is a name and value stored in the file's own metadata.
    pub fn create(path: &Path, label: Option<(&str, String)>) -> Result<Writer> {
        if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
            std::fs::create_dir_all(dir)?;
        }
        let props = WriterProperties::builder()
            .set_compression(Compression::SNAPPY)
            .set_dictionary_enabled(true)
            .set_statistics_enabled(EnabledStatistics::None)
            .set_max_row_group_size(262144)
            .set_key_value_metadata(label.map(|(k, v)| vec![KeyValue::new(k.to_string(), v)]))
            .build();
        Ok(Writer {
            inner: ArrowWriter::try_new(File::create(path)?, schema(), Some(props))?,
            rows: 0,
        })
    }

    pub fn write(&mut self, batch: &RecordBatch) -> Result<()> {
        self.inner.write(batch)?;
        self.rows += batch.num_rows();
        Ok(())
    }

    /// Write the footer and return the row count. No rows may follow.
    pub fn finish(&mut self) -> Result<usize> {
        self.inner.finish()?;
        Ok(self.rows)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use arrow::array::AsArray;

    pub(crate) fn row(kind: &'static str, ts: i64) -> Decision {
        Decision {
            match_id: "m".into(),
            player: "p".into(),
            champion: 1,
            role: "TOP".into(),
            opponent: 2,
            patch: "16.21".into(),
            win: 1,
            kind,
            action: vec![3],
            slot: 0,
            ts,
            available_gold: 500,
            inventory_gold: 0,
            component_gold: 0,
            gold_exact: true,
            inventory: Vec::new(),
            kills: 0,
            plates: 0,
            monsters: 0,
            lead: 0,
            ahead: 0,
            damage: "unknown",
            enemy: [0.1, 0.2, 0.3],
            ally: [0.0; 3],
            z0: 0.5,
            skill: 0.0,
            history: Vec::new(),
            ahead_gold: 0,
            ahead_role: "".into(),
            weight: 1.0,
        }
    }

    #[test]
    fn history_is_a_list_of_flat_structs() {
        let mut legendary = row("legendary", 9);
        legendary.history = vec![row("component", 1), row("component", 2)];
        let b = batch(&[&row("component", 1), &legendary]).unwrap();
        assert_eq!(b.schema(), schema());
        let history = b.column_by_name("history").unwrap().as_list::<i32>();
        assert_eq!(history.value_offsets(), &[0, 0, 2]);
        let mut nested = legendary.clone();
        nested.history[0].history = vec![row("component", 0)];
        assert!(batch(&[&nested]).is_err());
    }
}
