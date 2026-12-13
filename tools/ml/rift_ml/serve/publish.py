"""Validate completed model products with the web parsers before publishing any file."""

import json
import subprocess
from pathlib import Path

VERSION = "game-state-products-v5"
FILES = dict(
    modelCard="model-card",
    champions="champion-scaling",
    gold="gold-value",
    objectives="objective-value",
)


def publish(root, champions, details, datasets):
    index = dict(champions, version=6, detailBaseUrl="/data/champions/details/")
    if not index["tierRows"] or not index["roles"] or not datasets:
        raise ValueError("No publishable model products")
    files = {"champions/index.json": index}
    for cid in {r["championId"] for r in index["tierRows"]}:
        files[f"champions/details/{cid}.json"] = dict(details[cid], version=6)
    state = dict(schemaVersion=VERSION, datasets=[])
    for dataset_id, products in datasets.items():
        if (
            not dataset_id.replace("-", "").replace("_", "").replace(".", "").isalnum()
            or "/" in dataset_id
        ):
            raise ValueError("Invalid dataset id")
        for key, name in FILES.items():
            files[f"game-state/{dataset_id}/{name}.json"] = dict(
                products[key], productsVersion=VERSION, datasetId=dataset_id
            )
        summary = {
            key: products["modelCard"][key]
            for key in ("platform", "population", "patch", "createdAt", "matches")
        }
        state["datasets"].append(dict(summary, datasetId=dataset_id))
    files["game-state/index.json"] = state
    script = """
import {parsePublishedChampionsIndex,parsePublishedChampionDetail} from './src/domains/champions/published.ts'
import {parseGameStateIndex,parseGameStateProducts,GAME_STATE_FILES} from './src/domains/game-state/artifacts.ts'
import {readFileSync} from 'node:fs'
const f=JSON.parse(readFileSync(0,'utf8'))
const index=parsePublishedChampionsIndex(f['champions/index.json'])
for(const id of new Set(index.tierRows.map(r=>r.championId))) parsePublishedChampionDetail(f['champions/details/'+id+'.json'],id)
for(const {datasetId:id} of parseGameStateIndex(f['game-state/index.json']).datasets){
  parseGameStateProducts(id,Object.fromEntries(Object.entries(GAME_STATE_FILES).map(([k,name])=>[k,f['game-state/'+id+'/'+name]])))
}
"""
    subprocess.run(
        ["pnpm", "exec", "tsx", "-e", script],
        input=json.dumps(files, allow_nan=False),
        text=True,
        cwd=Path(__file__).resolve().parents[4],
        check=True,
    )
    for name, data in files.items():
        path = Path(root) / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(data, separators=(",", ":")) + "\n")
