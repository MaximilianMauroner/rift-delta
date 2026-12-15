"""Grade an ordered draft against the mounted posterior snapshot."""

import json
import math
from collections import Counter, defaultdict

from scipy.special import expit

from ..pro.draft_and_style import Draft, upset
from ..pro.publish import restore_state
from ..pro.state_space import DAY


def load_pro(path, slot):
    data = json.loads((path / "model.json").read_text())
    if slot == "p1_state_space":
        return restore_state(path), data["throughMs"]
    if slot == "p2_rapm":
        return data["players"]
    if slot == "p4_style":
        return data
    model = Draft(data["embeddings"])
    model.weights = data["weights"]
    model.counts = Counter(data["counts"])
    model.experience = defaultdict(Counter, {k: Counter(v) for k, v in data["experience"].items()})
    model.meta = data.get("meta", {})
    model.meta_half_life = data.get("meta_half_life", 30)
    return model


def grade(body, draft, snapshot, players, style):
    state, cutoff = snapshot
    teams = [body.get(k, {}) for k in ("blueTeam", "redTeam")]
    names = [team.get("name") for team in teams]
    rosters, strengths = [], []
    for name, team in zip(names, teams):
        current = state.rosters.get(name, [])
        roster = team.get("players", current)
        rosters.append(roster)
        baseline = state.snapshot(name, cutoff / DAY)[1] if current else 0
        if "rating" in team:
            baseline = (team["rating"] - 1500) * math.log(10) / 130

        def rating(lineup):
            return sum(players.get(p, {}).get("mean", 0) for p in lineup)

        strengths.append(baseline + rating(roster) - rating(current))
    offset = strengths[0] - strengths[1]
    pre = float(expit(offset))
    matchup = upset(style, *names, pre) if all(n in style["profiles"] for n in names) else None
    turns = body.get("turns") or sorted(
        [
            dict(row, action=action)
            for action in ("pick", "ban")
            for row in body.get(action + "s", [])
        ],
        key=lambda row: row["turn"],
    )
    if not turns or any(t["action"] not in ("pick", "ban") for t in turns):
        raise ValueError("Invalid draft")
    sides = ("blue", "red")
    actions = [(sides.index(t["side"]), t["action"], t["champion"]) for t in turns]
    excluded = set(body.get("fearlessRestricted", []))
    t = cutoff / DAY if cutoff is not None else None
    grades = []
    z = offset
    if t is not None:
        z += sum(
            draft.weights.get(k, 0) * v
            for k, v in draft.context(rosters, excluded, t).items()
        )
    for row in draft.grade(actions, rosters, excluded, offset, t=t):
        s, action, c = row["side"], row["action"], row["champion"]
        z += sum(
            draft.weights.get(k, 0) * v
            for k, v in draft.features(s, action, c, rosters, excluded).items()
        )
        delta = row["deltaPp"]
        grades.append(
            dict(
                row,
                side=sides[s],
                deltaPp=delta * (1 - 2 * s),
                alternative=None,
                grade="Positive" if delta > 0 else "Negative" if delta < 0 else "Neutral",
            )
        )
    return dict(
        preDraftWinProbability=pre,
        postDraftWinProbability=float(expit(z)),
        draftGrades=grades,
        modelVersion="p3_pro_draft",
        styleMatchup=matchup,
    )
