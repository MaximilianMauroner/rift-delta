"""Scheduled Railway entry point for P1 Pro model training only.

This is the sole owner-approved entry point that may run outside Google Colab.
It requires both an explicit opt-in environment variable and Railway's runtime
service/environment identifiers, and it trains only the Pro P1 publication.
"""

import argparse
import json
import os
import resource
import sys
from collections.abc import Mapping
from pathlib import Path

from rift_ml.lake import pro as pro_lake
from rift_ml.pro import publish as pro_publish

OPT_IN_ENV = "RIFT_PRO_SCHEDULED_TRAIN"
REQUIRED_RAILWAY_ENV = ("RAILWAY_SERVICE_ID", "RAILWAY_ENVIRONMENT_ID")


def require_scheduled_railway_env(env: Mapping[str, str] | None = None) -> None:
    """Refuse execution unless both explicit opt-in and Railway runtime vars are set."""
    source = os.environ if env is None else env
    if (source.get(OPT_IN_ENV) or "").strip() != "1":
        raise SystemExit(
            f"Scheduled Pro P1 training requires {OPT_IN_ENV}=1 alongside Railway runtime variables."
        )
    missing = [name for name in REQUIRED_RAILWAY_ENV if not (source.get(name) or "").strip()]
    if missing:
        raise SystemExit(
            "Scheduled Pro P1 training is allowed only in the Railway cron service; "
            f"missing {', '.join(missing)}."
        )


def _peak_rss_bytes() -> int:
    usage = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return int(usage if sys.platform == "darwin" else usage * 1024)


def run_scheduled(
    data_dir: Path,
    out_dir: Path,
    *,
    as_of_ms: int | None = None,
    env: Mapping[str, str] | None = None,
) -> dict[str, object]:
    """Build the Pro lake from restored raw files and publish pro.json."""
    require_scheduled_railway_env(env)
    out_dir.mkdir(parents=True, exist_ok=True)
    lake_dir = out_dir / "lake"
    lake_counts = pro_lake.build(data_dir, lake_dir)
    pro_publish.publish(lake_dir, out_dir, as_of_ms=as_of_ms)
    pro_path = out_dir / "pro.json"
    pro = json.loads(pro_path.read_text(encoding="utf-8"))
    return {
        "proJson": str(pro_path),
        "games": len(pro.get("gamePredictions", {})),
        "lakeGames": lake_counts["pro_games"],
        "throughMs": pro["throughMs"],
        "teams": len(pro.get("teams", {})),
        "peakRssBytes": _peak_rss_bytes(),
    }


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--as-of-ms", type=int, default=None)
    args = parser.parse_args(argv)
    summary = run_scheduled(args.data_dir, args.out_dir, as_of_ms=args.as_of_ms)
    print(json.dumps(summary, separators=(",", ":")))


if __name__ == "__main__":
    main()
