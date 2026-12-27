"""Mirror the Arrow fixture in ml-serve's slim_events_replay_like_full_events."""

from rift_ml.lake.timeline import LiveState, event_json


def test_slim_review_events():
    state = LiveState()
    rows = [
        dict(timestamp_ms=100, event_type="LEVEL_UP", participant_id=6, level=9, raw_json=b""),
        dict(timestamp_ms=200, event_type="ITEM_PURCHASED", participant_id=1, item_id=1001, raw_json=None),
        dict(timestamp_ms=300, event_type="CHAMPION_KILL", killer_id=1, victim_id=6,
             assisting_ids=[2], raw_json=b"{}"),
    ]
    events = [event_json(row) for row in rows]
    assert events == [
        dict(timestamp=100, type="LEVEL_UP", participantId=6, level=9),
        dict(timestamp=200, type="ITEM_PURCHASED", participantId=1, itemId=1001),
        dict(timestamp=300, type="CHAMPION_KILL", killerId=1, victimId=6, assistingParticipantIds=[2]),
    ]
    for event in events:
        state.apply(event)
    assert state.until[5] == 28300
    assert state.kda["assists"][1] == 1
