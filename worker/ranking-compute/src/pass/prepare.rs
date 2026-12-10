use super::*;
use crate::engine::{boundary_after, js_space, starts_word};
use ranking_contracts::{js_log, js_pow, number_text};

/// `prepareRatingUtcDateBoundary` after completed placement residuals: entity-local decay, then missing entities.
/// Each team and league decays once, on its first match of the date in replay order.
pub(super) fn entities(
    model: &Model,
    frame: &Frame,
    teams: &mut Teams,
    leagues: &mut Leagues,
) -> Result<()> {
    let order = replay_order(frame);
    let mut first_teams = Vec::new();
    let mut first_leagues = Vec::new();
    let mut seen_teams = vec![false; frame.teams.len()];
    let mut seen_leagues = vec![false; frame.leagues.len()];
    for member in &order {
        for side in &member.sides {
            if !std::mem::replace(&mut seen_teams[side.team], true) {
                first_teams.push((side.team, *member));
            }
        }
        for side in &member.sides {
            if !std::mem::replace(&mut seen_leagues[side.league], true) {
                first_leagues.push((side.league, *member));
            }
        }
    }
    for (team, member) in first_teams {
        team_context(model, frame, teams, team, member)?;
    }
    for (league, member) in first_leagues {
        league_context(model, frame, leagues, league, member)?;
    }
    for member in &order {
        for side in &member.sides {
            ensure_team(model, teams, side.team);
        }
        for side in &member.sides {
            if teams.execution.get(side.team).is_none() {
                teams.execution.set(side.team, model.initial_team_rating);
            }
        }
        for side in &member.sides {
            if teams.uncertainty.get(side.team).is_none() {
                teams.uncertainty.set(side.team, model.maximum_uncertainty);
            }
        }
        for side in &member.sides {
            ensure_league(model, frame, leagues, side.league);
        }
    }
    Ok(())
}

/// `sideAdjustmentsFromSamples`: each sampled patch's blue-side edge in rating points, shrunk by its sample size.
pub(super) fn side_edges(model: &Model, samples: &[(String, SideSample)]) -> Vec<(String, f64)> {
    samples
        .iter()
        .map(|(key, sample)| {
            let blue_wins = sample.blue_wins.0 + 0.5;
            let red_wins = sample.total.0 - sample.blue_wins.0 + 0.5;
            let raw_edge = (400.0 / js_log(10.0)) * js_log(blue_wins / red_wins);
            let shrinkage =
                sample.total.0 / (sample.total.0 + model.side_adjustment_shrinkage_games);
            (key.clone(), raw_edge * shrinkage)
        })
        .collect()
}

/// The date's members in `compareReplayMatches` order: start time, recorded game number, replay identity.
fn replay_order(frame: &Frame) -> Vec<&Member> {
    fn time(member: &Member) -> &str {
        member.ordering.datetime_utc.as_deref().unwrap_or("")
    }
    fn number(member: &Member) -> f64 {
        bits(member.ordering.recorded_game_number).unwrap_or(0.0)
    }
    let mut members: Vec<_> = frame
        .series
        .iter()
        .flat_map(|series| &series.members)
        .collect();
    members.sort_by(|left, right| {
        compare_code_units(time(left), time(right))
            .then(
                number(left)
                    .partial_cmp(&number(right))
                    .unwrap_or(std::cmp::Ordering::Equal),
            )
            .then_with(|| compare_code_units(&left.match_id, &right.match_id))
    });
    members
}

/// How far an entity's first match of the date is from its last rated match.
struct Since {
    days: f64,
    season_changed: bool,
    split_break: bool,
    split: Option<String>,
}

fn since(
    model: &Model,
    frame: &Frame,
    context: &ContextTables,
    entity: usize,
    member: &Member,
) -> Result<Since> {
    let days = match context
        .rated_date
        .get(entity)
        .filter(|date| !date.is_empty())
    {
        Some(previous) => days_between(previous, &frame.utc_date)?,
        None => 0.0,
    };
    let split = split_identity(member.season.0, &member.event);
    let previous_split = context.split.get(entity).filter(|split| !split.is_empty());
    Ok(Since {
        days,
        season_changed: context
            .season
            .num(entity)
            .is_some_and(|season| season != member.season.0),
        split_break: matches!((&split, previous_split), (Some(current), Some(previous)) if current != previous)
            && days >= model.split_break_minimum_gap_days,
        split,
    })
}

fn record(
    context: &mut ContextTables,
    entity: usize,
    frame: &Frame,
    member: &Member,
    since: Since,
) {
    context.rated_date.set(entity, frame.utc_date.clone());
    context.season.set(entity, member.season.0);
    if let Some(split) = since.split {
        context.split.set(entity, split);
    }
}

fn recency_retention(model: &Model, days: f64) -> f64 {
    js_pow(2.0, -days / model.recency_half_life_days)
}

/// `applyTeamContext`: both rating channels regress toward the initial rating, and momentum fades, across a gap in
/// days and then across the first of a season change, a split break or a patch change.
fn team_context(
    model: &Model,
    frame: &Frame,
    teams: &mut Teams,
    team: usize,
    member: &Member,
) -> Result<()> {
    let since = since(model, frame, &teams.context, team, member)?;
    let initial = model.initial_team_rating;
    let regress = |teams: &mut Teams, retention: f64| {
        for ratings in [&mut teams.rating, &mut teams.execution] {
            let rating = ratings.num(team).unwrap_or(initial);
            ratings.set(team, initial + retention * (rating - initial));
        }
    };
    if since.days > 0.0 {
        regress(teams, recency_retention(model, since.days));
    }
    let patch_changed = !member.patch.is_empty()
        && teams
            .last_patch
            .get(team)
            .is_some_and(|previous| !previous.is_empty() && *previous != member.patch);
    let fade = |teams: &mut Teams, retention: f64| {
        let momentum = teams.momentum.num(team).unwrap_or(0.0);
        teams.momentum.set(team, momentum * retention);
    };
    if since.season_changed {
        regress(teams, model.season_start_team_retention);
        teams.momentum.set(team, 0.0);
    } else if since.split_break {
        regress(teams, model.split_break_team_retention);
        fade(teams, model.momentum_split_retention);
    } else if patch_changed {
        regress(teams, model.normal_patch_team_retention);
        fade(teams, model.momentum_patch_retention);
    }
    record(&mut teams.context, team, frame, member, since);
    Ok(())
}

/// `applyLeagueContext`: the league score regresses toward its tier prior across a gap in days and then across a
/// season change or a split break.
fn league_context(
    model: &Model,
    frame: &Frame,
    leagues: &mut Leagues,
    league: usize,
    member: &Member,
) -> Result<()> {
    let since = since(model, frame, &leagues.context, league, member)?;
    let prior = model.league_prior(&frame.leagues[league].league);
    let mut regress = |retention: f64| {
        let score = leagues.score.num(league).unwrap_or(prior);
        leagues
            .score
            .set(league, prior + retention * (score - prior));
    };
    if since.days > 0.0 {
        regress(recency_retention(model, since.days));
    }
    if since.season_changed {
        regress(model.season_start_league_retention);
    } else if since.split_break {
        regress(model.split_break_league_retention);
    }
    record(&mut leagues.context, league, frame, member, since);
    Ok(())
}

/// `ensureTeamState`: a team without a rating starts every team map at its initial value.
fn ensure_team(model: &Model, teams: &mut Teams, team: usize) {
    if teams.rating.get(team).is_some() {
        return;
    }
    teams.rating.set(team, model.initial_team_rating);
    teams.execution.set(team, model.initial_team_rating);
    teams.previous_display.set(team, model.initial_team_rating);
    teams.momentum.set(team, 0.0);
    teams.roster_prior.set(team, 0.0);
    teams.latest_update.set(team, Source::Initial);
    teams.uncertainty.set(team, model.maximum_uncertainty);
    teams.wins.set(team, 0.0);
    teams.losses.set(team, 0.0);
    teams.form.set(team, Vec::new());
    teams.factor_sums.set(team, INITIAL_FACTORS);
    teams.factor_count.set(team, 0.0);
}

/// `ensureLeague`: a league without a score starts at its tier prior with an empty record.
fn ensure_league(model: &Model, frame: &Frame, leagues: &mut Leagues, league: usize) {
    if leagues.score.get(league).is_some() {
        return;
    }
    let prior = model.league_prior(&frame.leagues[league].league);
    leagues.score.set(league, prior);
    leagues.previous_score.set(league, prior);
    leagues.wins.set(league, 0.0);
    leagues.losses.set(league, 0.0);
    leagues.expected_wins.set(league, 0.0);
    leagues.opponent_sum.set(league, 0.0);
    leagues.form.set(league, Vec::new());
    leagues.match_count.set(league, 0.0);
}

/// `normalizedSplitIdentity`: the season with the event's first named split, else with its numbered split.
fn split_identity(season: f64, event: &str) -> Option<String> {
    let chars: Vec<char> = event.chars().map(|c| c.to_ascii_lowercase()).collect();
    let season = number_text(season);
    for start in 0..chars.len() {
        for name in ["winter", "spring", "summer", "fall", "autumn"] {
            if starts_word(&chars, start, name) && boundary_after(&chars, start + name.len()) {
                let name = if name == "autumn" { "fall" } else { name };
                return Some(format!("{season}:{name}"));
            }
        }
    }
    for start in 0..chars.len() {
        if !starts_word(&chars, start, "split") {
            continue;
        }
        let mut end = start + "split".len();
        while end < chars.len() && js_space(chars[end]) {
            end += 1;
        }
        if let Some(number @ '1'..='4') = chars.get(end).copied()
            && boundary_after(&chars, end + 1)
        {
            return Some(format!("{season}:split-{number}"));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::split_identity;

    #[test]
    fn split_identity_follows_the_javascript_patterns() {
        let cases = [
            ("LCK 2026 Spring", Some("2026:spring")),
            ("lec AUTUMN finals", Some("2026:fall")),
            ("Split 2 then Summer", Some("2026:summer")),
            ("LTA North Split\u{00a0}\u{feff}3", Some("2026:split-3")),
            ("Split3", Some("2026:split-3")),
            ("split 5 or Split 4", Some("2026:split-4")),
            ("Split 12", None),
            ("Splits 1", None),
            ("Springs_Summer1 Fallen", None),
            ("presplit 1", None),
            ("\u{017f}ummer \u{212a}", None),
            ("MSI 2026", None),
        ];
        for (event, expected) in cases {
            assert_eq!(
                split_identity(2026.0, event).as_deref(),
                expected,
                "{event}"
            );
        }
    }
}
