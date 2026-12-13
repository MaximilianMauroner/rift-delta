"""Approximate direct item stat changes while preserving the recorded combat sequence."""

from functools import lru_cache

from tools.soloq.choices.kit_features import (
    extract_item_stat_features,
    resolve_ddragon_patch_dir,
)

FIELDS = {
    "attackDamage": "ad",
    "abilityPower": "ap",
    "attackSpeed": "as_pct",
    "abilityHaste": "ability_haste",
    "armor": "armor",
    "magicResist": "mr",
    "healthMax": "hp",
    "movementSpeed": "ms_flat",
    "armorPen": "lethality",
    "armorPenPercent": "pct_arm_pen",
    "magicPen": "flat_magic_pen",
    "magicPenPercent": "pct_magic_pen",
    "lifesteal": "lifesteal_pct",
    "omnivamp": "omnivamp_pct",
}


@lru_cache(maxsize=8)
def stat_table(data, patch):
    try:
        path = resolve_ddragon_patch_dir(data / "raw/ddragon", patch)
    except FileNotFoundError:
        return {}
    if path.name.split(".")[:2] != patch.split("."):
        return {}
    return {i: item.features for i, item in extract_item_stat_features(path).items()}


def apply_stats(frame, pid, before, after):
    snapshots = frame.get("participantFrames", {})
    player = snapshots.get(str(pid), {})
    stats = player.get("championStats")
    if not stats or before == after:
        return
    adjusted = stats.copy()
    for field, attr in FIELDS.items():
        if field in stats:
            delta = after.get(attr, 0) - before.get(attr, 0)
            if delta:
                adjusted[field] = max(0, stats[field] + delta)
    if "health" in stats and stats.get("healthMax", 0) > 0:
        adjusted["health"] = (
            stats["health"] * adjusted["healthMax"] / stats["healthMax"]
        )
    frame["participantFrames"] = {
        **snapshots,
        str(pid): {**player, "championStats": adjusted},
    }
