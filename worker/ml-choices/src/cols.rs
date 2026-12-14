//! Typed column access that tolerates the physical variants pyarrow writes
//! (int32/int64, fixed-size or variable lists, utf8/large/view strings).

use std::sync::Arc;

use anyhow::{Context, Result, anyhow, bail};
use arrow::array::{
    Array, ArrayRef, AsArray, BinaryArray, BooleanArray, Float64Array, Int64Array, ListArray,
    RecordBatch, StringArray,
};
use arrow::compute::cast;
use arrow::datatypes::{DataType, Field};

fn canonical(dt: &DataType) -> DataType {
    match dt {
        DataType::Int8
        | DataType::Int16
        | DataType::Int32
        | DataType::Int64
        | DataType::UInt8
        | DataType::UInt16
        | DataType::UInt32 => DataType::Int64,
        DataType::Float16 | DataType::Float32 | DataType::Float64 => DataType::Float64,
        DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View | DataType::Dictionary(_, _) => {
            DataType::Utf8
        }
        DataType::Binary | DataType::LargeBinary | DataType::BinaryView => DataType::Binary,
        DataType::List(f)
        | DataType::LargeList(f)
        | DataType::FixedSizeList(f, _)
        | DataType::ListView(f) => DataType::List(Arc::new(Field::new(
            f.name(),
            canonical(f.data_type()),
            true,
        ))),
        other => other.clone(),
    }
}

pub fn column(batch: &RecordBatch, name: &str) -> Result<ArrayRef> {
    let col = batch
        .column_by_name(name)
        .ok_or_else(|| anyhow!("missing column {name}"))?;
    let target = canonical(col.data_type());
    if &target == col.data_type() {
        return Ok(col.clone());
    }
    cast(col, &target).with_context(|| format!("cast {name} to {target}"))
}

pub fn ints(batch: &RecordBatch, name: &str) -> Result<Int64Array> {
    Ok(column(batch, name)?
        .as_primitive::<arrow::datatypes::Int64Type>()
        .clone())
}

pub fn floats(batch: &RecordBatch, name: &str) -> Result<Float64Array> {
    Ok(column(batch, name)?
        .as_primitive::<arrow::datatypes::Float64Type>()
        .clone())
}

pub fn strings(batch: &RecordBatch, name: &str) -> Result<StringArray> {
    Ok(column(batch, name)?.as_string::<i32>().clone())
}

pub fn binaries(batch: &RecordBatch, name: &str) -> Result<BinaryArray> {
    Ok(column(batch, name)?.as_binary::<i32>().clone())
}

pub fn bools(batch: &RecordBatch, name: &str) -> Result<BooleanArray> {
    let col = batch
        .column_by_name(name)
        .ok_or_else(|| anyhow!("missing column {name}"))?;
    Ok(col.as_boolean().clone())
}

pub fn lists(batch: &RecordBatch, name: &str) -> Result<ListArray> {
    let col = column(batch, name)?;
    match col.data_type() {
        DataType::List(_) => Ok(col.as_list::<i32>().clone()),
        other => bail!("{name} is {other}, expected a list"),
    }
}

/// Value of a non-null integer cell.
pub fn need<T: Copy>(v: Option<T>, what: &str) -> Result<T> {
    v.ok_or_else(|| anyhow!("unexpected null {what}"))
}

pub fn opt_i64(a: &Int64Array, i: usize) -> Option<i64> {
    a.is_valid(i).then(|| a.value(i))
}

/// Flatten row `row` of a `list<int>` column into nullable ints.
pub fn row_ints(list: &ListArray, row: usize) -> Result<Vec<Option<i64>>> {
    if list.is_null(row) {
        bail!("unexpected null list");
    }
    let values = list.values().as_primitive::<arrow::datatypes::Int64Type>();
    let offsets = list.value_offsets();
    let (a, b) = (offsets[row] as usize, offsets[row + 1] as usize);
    Ok((a..b).map(|k| opt_i64(values, k)).collect())
}

/// Row `row` of a `list<list<int>>` column.
pub fn row_ints2(list: &ListArray, row: usize) -> Result<Vec<Vec<Option<i64>>>> {
    if list.is_null(row) {
        bail!("unexpected null list");
    }
    let inner = list.values().as_list::<i32>();
    let offsets = list.value_offsets();
    (offsets[row] as usize..offsets[row + 1] as usize)
        .map(|k| row_ints(inner, k))
        .collect()
}

pub fn row_strings(list: &ListArray, row: usize) -> Result<Vec<String>> {
    if list.is_null(row) {
        bail!("unexpected null list");
    }
    let values = list.values().as_string::<i32>();
    let offsets = list.value_offsets();
    (offsets[row] as usize..offsets[row + 1] as usize)
        .map(|k| {
            if values.is_null(k) {
                bail!("unexpected null string");
            }
            Ok(values.value(k).to_string())
        })
        .collect()
}

pub fn row_bools(list: &ListArray, row: usize) -> Result<Vec<Option<bool>>> {
    if list.is_null(row) {
        bail!("unexpected null list");
    }
    let values = list.values().as_boolean();
    let offsets = list.value_offsets();
    Ok((offsets[row] as usize..offsets[row + 1] as usize)
        .map(|k| values.is_valid(k).then(|| values.value(k)))
        .collect())
}
