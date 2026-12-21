use std::path::PathBuf;

use anyhow::{Context, Result, bail};

const USAGE: &str = "usage: rift-ml-lake --data-dir DIR (--out-dir DIR [--limit N] | --review-root DIR [--stream] [--compact] [--max-partitions N]) [--workers N]";

fn main() -> Result<()> {
    let mut data_dir = None;
    let mut out_dir = None;
    let mut review_root = None;
    let mut stream = false;
    let mut compact = false;
    let mut max_partitions = None;
    let mut limit = None;
    let mut workers = None;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        let (name, inline) = match arg.split_once('=') {
            Some((n, v)) => (n.to_owned(), Some(v.to_owned())),
            None => (arg.clone(), None),
        };
        if name == "-h" || name == "--help" {
            println!("{USAGE}");
            return Ok(());
        }
        if inline.is_none() && matches!(name.as_str(), "--stream" | "--compact") {
            stream |= name == "--stream";
            compact |= name == "--compact";
            continue;
        }
        let value = match inline {
            Some(v) => v,
            None => args
                .next()
                .with_context(|| format!("{name} needs a value\n{USAGE}"))?,
        };
        match name.as_str() {
            "--data-dir" => data_dir = Some(PathBuf::from(value)),
            "--review-root" => review_root = Some(PathBuf::from(value)),
            "--out-dir" => out_dir = Some(PathBuf::from(value)),
            "--limit" => limit = Some(value.parse::<usize>().context("--limit")?),
            "--max-partitions" => {
                max_partitions = Some(value.parse::<usize>().context("--max-partitions")?)
            }
            "--workers" => workers = Some(value.parse::<usize>().context("--workers")?),
            _ => bail!("unknown argument {name}\n{USAGE}"),
        }
    }
    let data_dir = data_dir.context(USAGE)?;
    let workers = workers.filter(|w| *w > 0).unwrap_or_else(|| {
        std::thread::available_parallelism()
            .map_or(1, |n| n.get())
            .min(6)
    });
    match (review_root, out_dir) {
        (Some(root), None) if limit.is_none() => {
            let input = std::io::stdin();
            let result = rift_ml_lake::review::refresh(
                &data_dir,
                &root,
                workers,
                compact,
                max_partitions.unwrap_or(rift_ml_lake::review::MAX_PARTITIONS),
                stream.then(|| input.lock()),
            )?;
            println!("{}", serde_json::to_string(&result)?);
        }
        (None, Some(out)) if !stream && !compact && max_partitions.is_none() => {
            let counts = rift_ml_lake::build(&data_dir, &out, limit, workers)?;
            println!("{}", counts.to_json());
        }
        _ => bail!("{USAGE}"),
    }
    Ok(())
}
