"""The v5 view of a match corpus: which split each match is in, and the shared prediction files.

The four splits are the ones game-state v5 was fit and scored on. A match gets its split from the
`gameCreation` boundaries in the frozen v5 model card, and only if the frozen v5 match-ID list
names it. A corpus that holds any other match is refused, so later games never enter by accident.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np

# Model-card name of each split, oldest first. `fit` trains, `earlyStop` picks every setting,
# `calibrate` fits the calibrator, `test` is scored once per registered configuration.
SPLITS = ("fit", "earlyStop", "calibrate", "test")
CARD_SPLITS = ("train", "earlyStop", "calibrate", "test")
PREDICTION_FIELDS = ("match_id", "minute", "y", "split", "raw", "p")


@dataclass
class FrozenView:
    match_ids: set[str]
    first_game_creation: int
    last_game_creation: tuple[int, ...]
    matches: tuple[int, ...]
    frames: tuple[int, ...]
    patch: str


def load_frozen(frozen_dir: Path) -> FrozenView:
    """Read dataset-match-ids.txt and model-card.json of a frozen game-state model."""
    card = json.loads((frozen_dir / "model-card.json").read_text(encoding="utf8"))
    ids = {line.strip() for line in (frozen_dir / "dataset-match-ids.txt").read_text(encoding="utf8").splitlines() if line.strip()}
    splits = [card["splits"][name] for name in CARD_SPLITS]
    return FrozenView(
        match_ids=ids,
        first_game_creation=int(splits[0]["firstGameCreation"]),
        last_game_creation=tuple(int(split["lastGameCreation"]) for split in splits),
        matches=tuple(int(split["matches"]) for split in splits),
        frames=tuple(int(split["frames"]) for split in splits),
        patch=str(card["patch"]),
    )


def assign_splits(match_ids: np.ndarray, game_creation: np.ndarray, frozen: FrozenView) -> np.ndarray:
    """Index into SPLITS per match. Stops on a match the frozen model never saw."""
    unknown = [str(match_id) for match_id in match_ids if str(match_id) not in frozen.match_ids]
    if unknown:
        raise SystemExit(f"{len(unknown)} matches are not on the frozen match-ID list, for example {unknown[:3]}")
    created = np.asarray(game_creation, dtype=np.int64)
    if len(created) and (created.min() < frozen.first_game_creation or created.max() > frozen.last_game_creation[-1]):
        raise SystemExit("A match was created outside the time range of the frozen splits")
    return np.searchsorted(np.asarray(frozen.last_game_creation, dtype=np.int64), created, side="left").astype(np.int8)


def check_complete(split: np.ndarray, frames_per_match: np.ndarray, frozen: FrozenView) -> None:
    """Stop unless every split has exactly the matches and minute frames of the frozen model card."""
    matches = tuple(int(np.sum(split == code)) for code in range(len(SPLITS)))
    frames = tuple(int(frames_per_match[split == code].sum()) for code in range(len(SPLITS)))
    if matches != frozen.matches or frames != frozen.frames:
        raise SystemExit(f"The corpus differs from the frozen splits {SPLITS}: matches {matches} against {frozen.matches}, "
                         f"frames {frames} against {frozen.frames}")


def save_predictions(path: Path, **columns: np.ndarray) -> None:
    """One row per minute frame: match ID, minute, result for blue, split name, raw V and calibrated P(blue wins)."""
    if set(columns) != set(PREDICTION_FIELDS) or len({len(value) for value in columns.values()}) != 1:
        raise ValueError(f"Predictions need equally long columns {PREDICTION_FIELDS}")
    order = np.lexsort((columns["minute"], columns["match_id"]))
    np.savez_compressed(path, **{name: np.asarray(value)[order] for name, value in columns.items()})


def load_predictions(path: Path, split: str | None = None) -> dict[str, np.ndarray]:
    """Rows of one split (or all), sorted by match ID and minute."""
    with np.load(path, allow_pickle=False) as stored:
        columns = {name: stored[name] for name in PREDICTION_FIELDS}
    keep = np.ones(len(columns["minute"]), dtype=bool) if split is None else columns["split"] == split
    return {name: value[keep] for name, value in columns.items()}
