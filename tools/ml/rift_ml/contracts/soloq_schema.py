"""Slot i is Riot participant i+1. Teams are blue then red, lanes top/mid/bot."""

from dataclasses import make_dataclass

import pyarrow as pa

ROLES = ("TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY")
LANES = ("TOP_LANE", "MID_LANE", "BOT_LANE")
CHAMPION_STATS = """abilityHaste abilityPower armor armorPen armorPenPercent attackDamage attackSpeed
bonusArmorPenPercent bonusMagicPenPercent ccReduction cooldownReduction health healthMax healthRegen
lifesteal magicPen magicPenPercent magicResist movementSpeed omnivamp physicalVamp power powerMax
powerRegen spellVamp""".split()
OBJECTIVES = ("baron", "elder", "dragon", "soul", "grub", "herald", "atakhan")
I, L, F, S, B = pa.int32(), pa.int64(), pa.float32(), pa.string(), pa.bool_()


def players(t):
    return pa.list_(t, 10)


MATCHES_SCHEMA = pa.schema(
    dict(
        match_id=S,
        region=S,
        patch=S,
        queue_id=I,
        creation_ms=L,
        end_ms=L,
        duration_s=I,
        blue_win=B,
        has_timeline=B,
        player_ids=players(I),
        puuids=players(S),
        champions=players(I),
        roles=players(S),
        runes=players(pa.list_(I, 6)),
        shards=players(pa.list_(I, 3)),
        spells=players(pa.list_(I, 2)),
        bans=players(I),
    )
)
FRAME_STATS = """total_gold current_gold xp level cs kills deaths assists pos_x pos_y
physical_damage_to_champions magic_damage_to_champions true_damage_to_champions damage_taken""".split()
FRAMES_SCHEMA = pa.schema(
    dict(
        match_id=S,
        frame_idx=I,
        timestamp_ms=L,
        minute=I,
        is_terminal_partial=B,
        last_event_ms=L,
        **dict.fromkeys(FRAME_STATS, players(I)),
        living=players(B),
        respawn_s=players(F),
        has_baron=players(B),
        has_elder=players(B),
        champion_stats=players(pa.struct(dict.fromkeys(CHAMPION_STATS, I))),
        items=players(pa.list_(I, 6)),
        turrets_remaining=pa.list_(pa.list_(I, 3), 2),
        inhibitor_respawn_s=pa.list_(pa.list_(F, 3), 2),
        **{k + s: pa.list_(t, 2) for k in OBJECTIVES for s, t in [("_count", I), ("_last_ms", L)]},
        baron_buff_s=pa.list_(F, 2),
        elder_buff_s=pa.list_(F, 2),
    )
)
EVENTS_SCHEMA = pa.schema(
    dict(
        match_id=S,
        timestamp_ms=L,
        frame_idx=I,
        event_idx=I,
        event_type=S,
        participant_id=I,
        team_id=I,
        item_id=I,
        before_id=I,
        after_id=I,
        killer_id=I,
        victim_id=I,
        assisting_ids=pa.list_(I),
        building_type=S,
        lane_type=S,
        monster_type=S,
        monster_subtype=S,
        ward_type=S,
        gold_delta=I,
        level=I,
        pos_x=I,
        pos_y=I,
        raw_json=pa.binary(),
    )
)
HISTORY_SCHEMA = pa.schema(
    dict(
        match_id=S,
        player_slot=I,
        puuid=S,
        games=I,
        wins=I,
        champ_games=I,
        champ_wins=I,
        role_counts=pa.list_(I, 5),
        recent_games=I,
        recent_wins=I,
        session_games=I,
        skill=F,
        skill_var=F,
        gold_residual=F,
        xp_residual=F,
        dmg_residual=F,
        vision_residual=F,
        death_residual=F,
        last_end_ms=L,
        pregame_rank_mmr=F,
        pregame_rank_observed=B,
        rank_as_of_ms=L,
    )
)
SCHEMAS = {
    "matches": MATCHES_SCHEMA,
    "frames": FRAMES_SCHEMA,
    "events": EVENTS_SCHEMA,
    "history": HISTORY_SCHEMA,
}


def _python_type(t):
    if pa.types.is_fixed_size_list(t) or pa.types.is_list(t):
        return list[_python_type(t.value_type) | None]
    if pa.types.is_struct(t):
        return dict[str, int]
    return {I: int, L: int, F: float, S: str, B: bool, pa.binary(): bytes}[t]


def _row(name, schema):
    return make_dataclass(
        name, [(f.name, _python_type(f.type) | None) for f in schema], frozen=True, slots=True
    )


Match = _row("Match", MATCHES_SCHEMA)
Frame = _row("Frame", FRAMES_SCHEMA)
Event = _row("Event", EVENTS_SCHEMA)
History = _row("History", HISTORY_SCHEMA)
