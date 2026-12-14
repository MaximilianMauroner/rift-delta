use std::path::PathBuf;

use anyhow::{Context, Result, bail};

const USAGE: &str = "usage: rift-ml-lake --data-dir DIR --out-dir DIR [--limit N] [--workers N]";

fn main() -> Result<()> {
    let mut data_dir = None;
    let mut out_dir = None;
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
        let value = match inline {
            Some(v) => v,
            None => args
                .next()
                .with_context(|| format!("{name} needs a value\n{USAGE}"))?,
        };
        match name.as_str() {
            "--data-dir" => data_dir = Some(PathBuf::from(value)),
            "--out-dir" => out_dir = Some(PathBuf::from(value)),
            "--limit" => limit = Some(value.parse::<usize>().context("--limit")?),
            "--workers" => workers = Some(value.parse::<usize>().context("--workers")?),
            _ => bail!("unknown argument {name}\n{USAGE}"),
        }
    }
    let (Some(data_dir), Some(out_dir)) = (data_dir, out_dir) else {
        bail!("{USAGE}");
    };
    let workers = workers.filter(|w| *w > 0).unwrap_or_else(|| {
        std::thread::available_parallelism()
            .map_or(1, |n| n.get())
            .min(6)
    });
    let counts = rift_ml_lake::build(&data_dir, &out_dir, limit, workers)?;
    println!("{}", counts.to_json());
    Ok(())
}
