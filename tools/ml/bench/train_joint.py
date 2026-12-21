"""Verify all nine fresh slots together through both authenticated Chromium clients.

Run on the Coach Colab host, after the separate fit clocks and artifact checks.
Only the four slim Pro serving slots, Pro timing file and panel build are needed
from the Pro runtime. A new review index binds the combined release.
"""

import argparse
import contextlib
import json
import os
import subprocess
from pathlib import Path

from rift_ml.compute import require_colab
from train_check import check_joint, public_run, sha
from train_to_client import PRO_CLIENT, ROOT, write


def grade(args):
    env = {k: os.environ[k] for k in ("PATH", "ORT_DYLIB_PATH") if k in os.environ}
    env.update(NODE_ENV="production", TSX_TSCONFIG_PATH=str(ROOT / "tsconfig.app.json"))
    return json.loads(subprocess.check_output(
        ["node", "--import", "tsx", PRO_CLIENT, args.panel, args.bin / "rift-ml-serve",
         args.models, args.catalog, args.patch],
        cwd=ROOT, env=env,
    ))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("work", "coach", "pro", "panel", "catalog", "bin", "browser-dist"):
        parser.add_argument("--" + key, type=lambda s: Path(s).absolute(), required=True)
    parser.add_argument("--patch", default="16.24")
    args = parser.parse_args()
    require_colab()
    if not __debug__:
        parser.error("Assertions must be enabled")
    from review_refresh import Gateway
    from review_startup import prepare, select_games
    from rift_ml.serve.export import export

    os.umask(0o077)
    coach, pro = [public_run(root / "timings.json") for root in (args.coach, args.pro)]
    assert coach["product"] == "coach" and pro["product"] == "pro"
    binary = sha(args.bin / "rift-ml-serve")
    assert binary == coach["servingSha256"] == pro["servingSha256"]
    args.lake = args.coach / "soloq"
    args.work.mkdir()
    args.models = args.work / "serving"
    result = export(args.coach / "models", args.models, pro_models=args.pro / "serving")
    manifests = {slot: sha(args.models / slot / "manifest.json") for slot in result["slots"]}
    assert manifests == coach["package"]["freshManifests"] | pro["package"]["freshManifests"]
    receipt, prepared = prepare(args)
    source = json.loads(receipt.read_bytes())
    assert [s["sha256"] for s in source["sources"]] == [
        coach["inputsSha256"][key] for key in ("matches", "frames", "events", "history")
    ]
    assert source["oof"] == coach["scores"]["oof"]["sha256"]
    queries, count = select_games(args.lake, 1)
    assert count == 1
    with contextlib.closing(
        Gateway(args, args.lake, flat=True, browser_dist=args.browser_dist, index=receipt)
    ) as client:
        review = client.call(tab="navigate", lookup=queries[0], generation=None)
        assert client.call(status=True)["spawns"] == 1
    draft = grade(args)
    keys = ("wire", "render", "deadlineMisses")
    report = {
        "manifests": manifests,
        "servingSha256": binary,
        "draftGames": pro["evaluation"]["draftGames"],
        "index": {
            "receipt": prepared["receipt"], "matches": prepared["matches"],
            "oof": prepared["oof"], "oofSha256": source["oof"],
            "prepareSec": prepared["wallSec"], "bytes": prepared["bytes"],
        },
        "browser": {
            "coach": {k: review[k] for k in (*keys, "curve", "typed", "generation")},
            "pro": {k: draft[k] for k in (*keys, "turns")},
        },
    }
    check_joint(report, coach, pro)
    output = args.work / "joint.json"
    write(output, report)
    print("Both clients matched all nine fresh slots, SHA-256", sha(output))


if __name__ == "__main__":
    main()
