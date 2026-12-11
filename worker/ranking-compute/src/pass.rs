mod member;
mod prepare;

use crate::engine::{
    Model, SeriesInput, SideStats, clamp, expected_score, fixed, js_max, js_min, normalize,
};
use crate::wire::{
    Bits, Colour, Commit, Components, Context, ContinuityState, DateResult, Factors, Frame,
    HistoryValues, Inserted, League, LeagueInsertions, LeaguePoint, Ledger, Member, MemberTrail,
    Outcome, Prepared, PreparedLeague, PreparedTeam, Role, Roster, SeriesFrame, SeriesInputTrail,
    SeriesResult, SeriesState, SeriesTrail, Side, SideSample, SideTrail, Source, Start, TeamAfter,
    TeamInsertions,
};
use chrono::{Datelike, NaiveDate};
use ranking_contracts::{Result, compare_code_units, js_round};

const BASE_UNAVAILABLE_CHANNELS: [&str; 4] = [
    "draft-skill:source-missing",
    "matchup-style:shadow-unavailable",
    "lineup-synergy:shadow-unavailable",
    "direct-region:derived-from-league-posterior",
];
const TRANSFER_SHRUNK_CHANNEL: &str = "domestic-relative-strength:global-transfer-shrunk";
const INITIAL_FACTORS: Factors = Factors {
    context: Bits(0.0),
    recency: Bits(0.0),
    execution: Bits(0.0),
    opponent: Bits(0.0),
    league: Bits(0.5),
};

/// One JS `Map` restricted to frame entities: values by index plus the keys it gained, in order.
struct Table<T> {
    values: Vec<Option<T>>,
    inserted: Vec<usize>,
}
impl<T> Table<T> {
    fn new(values: impl Iterator<Item = Option<T>>) -> Self {
        Self {
            values: values.collect(),
            inserted: Vec::new(),
        }
    }
    fn get(&self, index: usize) -> Option<&T> {
        self.values[index].as_ref()
    }
    fn set(&mut self, index: usize, value: T) {
        if self.values[index].is_none() {
            self.inserted.push(index);
        }
        self.values[index] = Some(value);
    }
}
impl Table<f64> {
    fn num(&self, index: usize) -> Option<f64> {
        self.values[index]
    }
    fn bits(&self, index: usize) -> Option<Bits> {
        self.values[index].map(Bits)
    }
    /// `addRatingDelta`: a zero delta, including negative zero, writes nothing.
    fn add_delta(&mut self, index: usize, delta: f64, initial: f64) {
        if delta == 0.0 {
            return;
        }
        let value = self.num(index).unwrap_or(initial);
        self.set(index, value + delta);
    }
}

fn bits(value: Option<Bits>) -> Option<f64> {
    value.map(|bits| bits.0)
}

/// When date preparation last rated each entity. Empty for a series start, which never reads it.
struct ContextTables {
    rated_date: Table<String>,
    season: Table<f64>,
    split: Table<String>,
}
impl ContextTables {
    fn new(start: Option<&[Context]>, entities: usize) -> Self {
        let column = |value: fn(&Context) -> Option<String>| {
            Table::new((0..entities).map(|index| start.and_then(|start| value(&start[index]))))
        };
        Self {
            rated_date: column(|context| context.last_rated_date.clone()),
            season: Table::new(
                (0..entities).map(|index| start.and_then(|start| bits(start[index].last_season))),
            ),
            split: column(|context| context.last_split.clone()),
        }
    }
    fn context(&self, index: usize) -> Context {
        Context {
            last_rated_date: self.rated_date.get(index).cloned(),
            last_season: self.season.bits(index),
            last_split: self.split.get(index).cloned(),
        }
    }
}

struct Teams<'f> {
    rating: Table<f64>,
    execution: Table<f64>,
    uncertainty: Table<f64>,
    momentum: Table<f64>,
    roster_prior: Table<f64>,
    continuity: Table<f64>,
    previous_display: Table<f64>,
    wins: Table<f64>,
    losses: Table<f64>,
    form: Table<Vec<Outcome>>,
    factor_sums: Table<Factors>,
    factor_count: Table<f64>,
    last_roster: Table<(Source, &'f Roster)>,
    last_patch: Table<String>,
    last_fingerprint: Table<String>,
    latest_update: Table<Source>,
    context: ContextTables,
}
impl<'f> Teams<'f> {
    fn new(frame: &'f Frame) -> Self {
        let teams = &frame.teams;
        Self {
            rating: Table::new(teams.iter().map(|t| bits(t.rating))),
            execution: Table::new(teams.iter().map(|t| bits(t.execution_rating))),
            uncertainty: Table::new(teams.iter().map(|t| bits(t.uncertainty))),
            momentum: Table::new(teams.iter().map(|t| bits(t.momentum))),
            roster_prior: Table::new(teams.iter().map(|t| bits(t.roster_prior_offset))),
            continuity: Table::new(teams.iter().map(|t| bits(t.roster_continuity))),
            previous_display: Table::new(teams.iter().map(|t| bits(t.previous_display_rating))),
            wins: Table::new(teams.iter().map(|t| bits(t.wins))),
            losses: Table::new(teams.iter().map(|t| bits(t.losses))),
            form: Table::new(teams.iter().map(|t| t.form.clone())),
            factor_sums: Table::new(teams.iter().map(|t| t.factors)),
            factor_count: Table::new(teams.iter().map(|t| bits(t.factor_count))),
            last_roster: Table::new(
                teams
                    .iter()
                    .map(|t| t.last_roster.as_ref().map(|roster| (Source::Prior, roster))),
            ),
            last_patch: Table::new(teams.iter().map(|t| t.last_patch.clone())),
            last_fingerprint: Table::new(teams.iter().map(|t| t.last_roster_fingerprint.clone())),
            latest_update: Table::new(
                teams
                    .iter()
                    .map(|t| t.has_latest_rating_update.then_some(Source::Prior)),
            ),
            context: ContextTables::new(
                match &frame.start {
                    Start::Date { teams, .. } => Some(teams),
                    Start::Series { .. } => None,
                },
                teams.len(),
            ),
        }
    }

    fn state(&self, frame: &Frame, team: usize) -> TeamAfter {
        TeamAfter {
            team: frame.teams[team].team.clone(),
            rating: self.rating.bits(team),
            execution_rating: self.execution.bits(team),
            uncertainty: self.uncertainty.bits(team),
            momentum: self.momentum.bits(team),
            roster_prior_offset: self.roster_prior.bits(team),
            roster_continuity: self.continuity.bits(team),
            previous_display_rating: self.previous_display.bits(team),
            wins: self.wins.bits(team),
            losses: self.losses.bits(team),
            form: self.form.get(team).cloned(),
            factors: self.factor_sums.get(team).copied(),
            factor_count: self.factor_count.bits(team),
            last_roster: self.last_roster.get(team).map(|(source, _)| *source),
            last_patch: self.last_patch.get(team).cloned(),
            last_roster_fingerprint: self.last_fingerprint.get(team).cloned(),
            latest_rating_update: self.latest_update.get(team).copied(),
        }
    }
}

struct Leagues {
    score: Table<f64>,
    previous_score: Table<f64>,
    wins: Table<f64>,
    losses: Table<f64>,
    expected_wins: Table<f64>,
    opponent_sum: Table<f64>,
    form: Table<Vec<Outcome>>,
    match_count: Table<f64>,
    last_event: Table<String>,
    last_updated: Table<String>,
    context: ContextTables,
}
impl Leagues {
    fn new(frame: &Frame) -> Self {
        let leagues = &frame.leagues;
        Self {
            score: Table::new(leagues.iter().map(|l| bits(l.score))),
            previous_score: Table::new(leagues.iter().map(|l| bits(l.previous_score))),
            wins: Table::new(leagues.iter().map(|l| bits(l.wins))),
            losses: Table::new(leagues.iter().map(|l| bits(l.losses))),
            expected_wins: Table::new(leagues.iter().map(|l| bits(l.expected_wins))),
            opponent_sum: Table::new(leagues.iter().map(|l| bits(l.opponent_rating_sum))),
            form: Table::new(leagues.iter().map(|l| l.form.clone())),
            match_count: Table::new(leagues.iter().map(|l| bits(l.match_count))),
            last_event: Table::new(leagues.iter().map(|l| l.last_event.clone())),
            last_updated: Table::new(leagues.iter().map(|l| l.last_updated.clone())),
            context: ContextTables::new(
                match &frame.start {
                    Start::Date { leagues, .. } => Some(leagues),
                    Start::Series { .. } => None,
                },
                leagues.len(),
            ),
        }
    }

    fn state(&self, frame: &Frame, league: usize) -> League {
        League {
            league: frame.leagues[league].league.clone(),
            score: self.score.bits(league),
            previous_score: self.previous_score.bits(league),
            wins: self.wins.bits(league),
            losses: self.losses.bits(league),
            expected_wins: self.expected_wins.bits(league),
            opponent_rating_sum: self.opponent_sum.bits(league),
            match_count: self.match_count.bits(league),
            form: self.form.get(league).cloned(),
            last_event: self.last_event.get(league).cloned(),
            last_updated: self.last_updated.get(league).cloned(),
        }
    }
}

/// `ratingBatchSnapshot`: the state every series of the date reads, taken before the first series.
struct Batch {
    rating: Vec<Option<f64>>,
    execution: Vec<Option<f64>>,
    momentum: Vec<Option<f64>>,
    roster_prior: Vec<Option<f64>>,
    uncertainty: Vec<Option<f64>>,
    league_score: Vec<Option<f64>>,
    league_matches: Vec<Option<f64>>,
}

/// The ordered series pass over one date. `batch` is the immutable pre-series snapshot; the tables are live state.
struct Pass<'f> {
    model: &'f Model,
    frame: &'f Frame,
    batch: Batch,
    result_ratings: Vec<f64>,
    teams: Teams<'f>,
    leagues: Leagues,
    /// The blue-side edge of each sampled patch, in rating points.
    side_edges: Vec<(String, f64)>,
    side_samples: Vec<(String, SideSample)>,
    processed: f64,
    recency: f64,
}

/// Values the canonical series result assigns to its two teams, read by a member's team.
struct ByTeam<'s> {
    teams: [usize; 2],
    result: &'s SeriesResult,
    observed: [f64; 2],
    strength: f64,
}
impl ByTeam<'_> {
    fn get(&self, team: usize, values: [Bits; 2], default: f64) -> f64 {
        if team == self.teams[0] {
            values[0].0
        } else if team == self.teams[1] {
            values[1].0
        } else {
            default
        }
    }
}

pub(crate) fn date(model: &Model, frame: &Frame) -> Result<DateResult> {
    let mut teams = Teams::new(frame);
    let mut leagues = Leagues::new(frame);
    let (prepared, side_edges) = match &frame.start {
        Start::Series { side_adjustments } => (
            None,
            side_adjustments
                .iter()
                .map(|(key, edge)| (key.clone(), edge.0))
                .collect(),
        ),
        Start::Date { .. } => {
            prepare::entities(model, frame, &mut teams, &mut leagues)?;
            let side_edges = prepare::side_edges(model, &frame.side_samples);
            let prepared = Prepared {
                teams: (0..frame.teams.len())
                    .map(|team| PreparedTeam {
                        state: teams.state(frame, team),
                        context: teams.context.context(team),
                    })
                    .collect(),
                leagues: (0..frame.leagues.len())
                    .map(|league| PreparedLeague {
                        state: leagues.state(frame, league),
                        context: leagues.context.context(league),
                    })
                    .collect(),
                side_adjustments: side_edges
                    .iter()
                    .map(|(key, edge)| (key.clone(), Bits(*edge)))
                    .collect(),
            };
            (Some(prepared), side_edges)
        }
    };
    let batch = Batch {
        rating: teams.rating.values.clone(),
        execution: teams.execution.values.clone(),
        momentum: teams.momentum.values.clone(),
        roster_prior: teams.roster_prior.values.clone(),
        uncertainty: teams.uncertainty.values.clone(),
        league_score: leagues.score.values.clone(),
        league_matches: leagues.match_count.values.clone(),
    };
    let mut pass = Pass {
        model,
        frame,
        result_ratings: batch
            .rating
            .iter()
            .map(|rating| rating.unwrap_or(model.initial_team_rating))
            .collect(),
        batch,
        teams,
        leagues,
        side_edges,
        side_samples: frame.side_samples.clone(),
        processed: frame.processed_match_count.0,
        recency: model.recency_weight(days_between(&frame.utc_date, &frame.last_date)?)?,
    };
    let series = frame
        .series
        .iter()
        .enumerate()
        .map(|(index, series)| pass.series(index, series))
        .collect::<Result<Vec<_>>>()?;
    Ok(pass.finish(prepared, series))
}

/// `Date.parse` of a UTC calendar date, in milliseconds relative to a fixed epoch.
fn epoch_ms(date: &str) -> Result<f64> {
    let date = NaiveDate::parse_from_str(date, "%Y-%m-%d").map_err(|e| e.to_string())?;
    Ok(f64::from(date.num_days_from_ce()) * 86_400_000.0)
}

/// Whole days from one UTC calendar date to a later one, and zero to an earlier one.
fn days_between(from: &str, to: &str) -> Result<f64> {
    Ok(js_max(
        0.0,
        (epoch_ms(to)? - epoch_ms(from)?) / 86_400_000.0,
    ))
}

fn series_state(best_of: u8, wins: [u32; 2], games: usize) -> SeriesState {
    let games = games as u64;
    let [a, b] = wins.map(u64::from);
    let best_of = u64::from(best_of);
    if games > best_of {
        return SeriesState::Unknown;
    }
    if best_of == 2 {
        return if games == 2 {
            SeriesState::Completed
        } else {
            SeriesState::Ongoing
        };
    }
    let needed = best_of / 2 + 1;
    if a > needed || b > needed {
        SeriesState::Unknown
    } else if a.max(b) >= needed {
        SeriesState::Completed
    } else {
        SeriesState::Ongoing
    }
}

fn strength_signal(games: usize, best_of: u8, wins: [u32; 2]) -> f64 {
    let needed = u32::from(best_of / 2) + 1;
    if wins[0].max(wins[1]) < needed {
        return 1.0;
    }
    let unused = js_max(0.0, f64::from(best_of) - games as f64);
    let bonus = if best_of > 1 {
        js_min(0.18, unused * 0.06)
    } else {
        0.0
    };
    1.0 + bonus
}

fn objectives(side: &Side) -> f64 {
    bits(side.towers).unwrap_or(0.0)
        + bits(side.dragons).unwrap_or(0.0)
        + bits(side.barons).unwrap_or(0.0) * 2.0
}

fn stats(side: &Side) -> SideStats {
    SideStats {
        kills: side.kills.0,
        gold: side.gold.0,
        objectives: objectives(side),
    }
}

fn role_name(role: Role) -> &'static str {
    match role {
        Role::Top => "Top",
        Role::Jungle => "Jungle",
        Role::Mid => "Mid",
        Role::Bot => "Bot",
        Role::Support => "Support",
    }
}

/// `rosterFingerprint`: complete rosters only, players stably sorted by role.
fn fingerprint(roster: &Roster) -> Option<String> {
    if !roster.completeness.is_complete() {
        return None;
    }
    let mut players: Vec<_> = roster.players.iter().collect();
    players.sort_by_key(|player| player.role as u8);
    Some(
        players
            .iter()
            .map(|player| format!("{}:{}", role_name(player.role), player.id))
            .collect::<Vec<_>>()
            .join("|"),
    )
}

fn push_form(form: Option<&Vec<Outcome>>, outcome: Outcome, keep: usize) -> Vec<Outcome> {
    let mut next = form.cloned().unwrap_or_default();
    next.push(outcome);
    let start = next.len().saturating_sub(keep);
    next.split_off(start)
}

fn outcome(won: bool) -> Outcome {
    if won { Outcome::W } else { Outcome::L }
}

impl<'f> Pass<'f> {
    fn league_name(&self, league: usize) -> &'f str {
        &self.frame.leagues[league].league
    }

    fn effective_league(&self, league: usize, raw: Option<f64>, matches: Option<f64>) -> f64 {
        let name = self.league_name(league);
        self.model.effective_league_rating(
            name,
            raw.unwrap_or_else(|| self.model.league_prior(name)),
            matches.unwrap_or(0.0),
        )
    }

    fn snapshot_league(&self, league: usize) -> f64 {
        self.effective_league(
            league,
            self.batch.league_score[league],
            self.batch.league_matches[league],
        )
    }

    fn live_league(&self, league: usize) -> f64 {
        self.effective_league(
            league,
            self.leagues.score.num(league),
            self.leagues.match_count.num(league),
        )
    }

    fn league_state(&self, league: usize) -> League {
        self.leagues.state(self.frame, league)
    }

    /// `sideAdjustmentFor`: half the blue-side edge of the member's patch, signed by the side's colour.
    fn side_adjustment(&self, member: &Member, side: usize) -> f64 {
        let Some(colour) = member.sides[side].colour else {
            return 0.0;
        };
        let edge = |key: &str| {
            self.side_edges
                .iter()
                .find(|(name, _)| name == key)
                .map(|(_, edge)| *edge)
        };
        let blue_edge = edge(&member.patch).or_else(|| edge("all")).unwrap_or(0.0);
        match colour {
            Colour::Blue => blue_edge / 2.0,
            Colour::Red => -blue_edge / 2.0,
        }
    }

    fn continuity(&mut self, team: usize, observed: Option<&Roster>, preserve_strength: bool) {
        let (Some(observed), Some((_, prior))) = (observed, self.teams.last_roster.get(team))
        else {
            return;
        };
        let Some(continuity) = self.model.roster_continuity(prior, observed) else {
            return;
        };
        let model = self.model;
        let initial = model.initial_team_rating;
        self.teams.continuity.set(team, continuity);
        let retention = if preserve_strength {
            1.0
        } else {
            model.roster_continuity_floor + (1.0 - model.roster_continuity_floor) * continuity
        };
        for ratings in [&mut self.teams.rating, &mut self.teams.execution] {
            let rating = ratings.num(team).unwrap_or(initial);
            ratings.set(team, initial + retention * (rating - initial));
        }
        self.result_ratings[team] = initial + retention * (self.result_ratings[team] - initial);
        if continuity < 1.0 {
            let uncertainty = self
                .teams
                .uncertainty
                .num(team)
                .unwrap_or(model.maximum_uncertainty);
            self.teams.uncertainty.set(
                team,
                clamp(
                    uncertainty + model.roster_change_uncertainty_penalty * (1.0 - continuity),
                    model.minimum_uncertainty,
                    model.maximum_uncertainty,
                ),
            );
        }
    }

    fn series(&mut self, index: usize, series: &'f SeriesFrame) -> Result<SeriesTrail> {
        let model = self.model;
        let last = series.members.len() - 1;
        let final_member = &series.members[last];
        for (side, preserve) in final_member
            .sides
            .iter()
            .zip(series.preserve_roster_strength)
        {
            self.continuity(side.team, side.roster.as_ref(), preserve);
        }
        let continuity = final_member.sides.each_ref().map(|side| ContinuityState {
            roster_continuity: self.teams.continuity.bits(side.team),
            rating: self.teams.rating.bits(side.team),
            execution_rating: self.teams.execution.bits(side.team),
            uncertainty: self.teams.uncertainty.bits(side.team),
        });
        let games = series.members.len();
        let state = series_state(series.best_of, series.wins, games);
        let outcome_a = match series.wins[0].cmp(&series.wins[1]) {
            std::cmp::Ordering::Equal => 0.5,
            std::cmp::Ordering::Greater => 1.0,
            std::cmp::Ordering::Less => 0.0,
        };
        let observed = [outcome_a, 1.0 - outcome_a];
        let strength = strength_signal(games, series.best_of, series.wins);
        let final_offsets = final_member.sides.each_ref().map(|side| {
            model.roster_prior_offset(
                side.roster.as_ref(),
                bits(side.player_adjustment),
                self.batch.roster_prior[side.team],
            )
        });
        let offsets = [
            if final_member.sides[0].team == series.teams[0] {
                final_offsets[0]
            } else {
                final_offsets[1]
            },
            if final_member.sides[1].team == series.teams[1] {
                final_offsets[1]
            } else {
                final_offsets[0]
            },
        ];
        let current_power_rating = [0, 1].map(|s| {
            let power = model.power_rating(
                self.result_ratings[series.teams[s]],
                self.snapshot_league(series.leagues[s]),
            );
            power + offsets[s] + self.batch.momentum[series.teams[s]].unwrap_or(0.0)
        });
        let uncertainty = series
            .teams
            .map(|team| self.batch.uncertainty[team].unwrap_or(model.maximum_uncertainty));
        let roster_continuity = series.teams.map(|team| self.teams.continuity.num(team));
        let input = SeriesInput {
            leagues: series.leagues.map(|league| self.league_name(league)),
            current_power_rating,
            uncertainty,
            roster_continuity,
            best_of: series.best_of,
            observed_outcome: observed,
            strength_signal: strength,
            event_k: final_member.event_k.0,
            international: final_member.international,
        };
        let result = model.series_result(&input)?;
        let by_team = ByTeam {
            teams: series.teams,
            result: &result,
            observed,
            strength,
        };
        let mut local = self.batch.execution.clone();
        let members = series
            .members
            .iter()
            .enumerate()
            .map(|(position, member)| {
                let series_final = state == SeriesState::Completed && member.id == final_member.id;
                self.member(
                    [index, position],
                    series,
                    member,
                    series_final,
                    &by_team,
                    &mut local,
                )
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(SeriesTrail {
            state,
            outcome_a: Bits(outcome_a),
            continuity,
            input: SeriesInputTrail {
                current_power_rating: current_power_rating.map(Bits),
                uncertainty: uncertainty.map(Bits),
                roster_continuity: roster_continuity.map(|value| value.map(Bits)),
                observed_outcome: observed.map(Bits),
                strength_signal: Bits(strength),
                event_k: final_member.event_k,
                international: final_member.international,
            },
            result,
            members,
        })
    }

    /// `updateLeagueStrength`. Its writes to copied score maps are discarded in Node, so only records change here.
    fn league_update(
        &mut self,
        member: &Member,
        by_team: &ByTeam,
        team: [usize; 2],
        league: [usize; 2],
        current_power: [f64; 2],
        base_league: [f64; 2],
    ) -> Result<[f64; 2]> {
        let [name_a, name_b] = league.map(|l| self.league_name(l));
        if league[0] == league[1]
            || name_a == "Unknown"
            || name_b == "Unknown"
            || !member.international
        {
            return Ok([0.0, 0.0]);
        }
        let delta = [fixed(base_league[0], 3)?, fixed(base_league[1], 3)?];
        let result = by_team.result;
        for s in 0..2 {
            let observed = by_team.get(team[s], by_team.observed.map(Bits), 0.0);
            let expected = by_team.get(
                team[s],
                [result.expected_outcome_a, result.expected_outcome_b],
                0.0,
            );
            self.league_record(member, league[s], observed, expected, current_power[1 - s]);
        }
        Ok(delta)
    }

    fn league_record(
        &mut self,
        member: &Member,
        league: usize,
        observed: f64,
        expected: f64,
        opponent: f64,
    ) {
        let tables = &mut self.leagues;
        let wins = tables.wins.num(league).unwrap_or(0.0);
        tables.wins.set(league, wins + observed);
        let losses = tables.losses.num(league).unwrap_or(0.0);
        tables.losses.set(league, losses + 1.0 - observed);
        let expected_wins = tables.expected_wins.num(league).unwrap_or(0.0);
        tables.expected_wins.set(league, expected_wins + expected);
        let opponent_sum = tables.opponent_sum.num(league).unwrap_or(0.0);
        tables.opponent_sum.set(league, opponent_sum + opponent);
        if observed != 0.5 {
            let form = push_form(tables.form.get(league), outcome(observed > 0.5), 6);
            tables.form.set(league, form);
        }
        let matches = tables.match_count.num(league).unwrap_or(0.0);
        tables.match_count.set(league, matches + 1.0);
        tables.last_event.set(league, member.event.clone());
        tables.last_updated.set(league, self.frame.utc_date.clone());
    }

    fn apply_league_delta(&mut self, league: usize, delta: f64) {
        if delta == 0.0 {
            return;
        }
        let current = self
            .leagues
            .score
            .num(league)
            .unwrap_or_else(|| self.model.league_prior(self.league_name(league)));
        self.leagues.previous_score.set(league, current);
        self.leagues.score.set(league, current + delta);
    }

    fn league_point(
        &self,
        member: &Member,
        [own, opponent]: [usize; 2],
        score: f64,
        delta: [f64; 2],
    ) -> Result<LeaguePoint> {
        let league = member.sides[own].league;
        let tables = &self.leagues;
        let wins = tables.wins.num(league).unwrap_or(0.0);
        let losses = tables.losses.num(league).unwrap_or(0.0);
        let matches = tables.match_count.num(league).unwrap_or(0.0);
        let expected = tables.expected_wins.num(league).unwrap_or(0.0);
        let over_expected = wins - expected;
        let international = matches > 0.0;
        let optional = |value: f64, digits: u8| -> Result<Option<Bits>> {
            Ok(if international {
                Some(Bits(fixed(value, digits)?))
            } else {
                None
            })
        };
        Ok(LeaguePoint {
            date: self.frame.utc_date.clone(),
            event: member.event.clone(),
            tier: member.tier.clone(),
            league: self.league_name(league).to_owned(),
            region: member.sides[own].region.clone(),
            opponent_league: self.league_name(member.sides[opponent].league).to_owned(),
            opponent_region: member.sides[opponent].region.clone(),
            result: outcome(delta[own] >= delta[opponent]),
            score: Bits(fixed(score, 1)?),
            delta: Bits(fixed(delta[own], 1)?),
            wins: Bits(wins),
            losses: Bits(losses),
            expected_wins: optional(expected, 2)?,
            wins_over_expected: optional(over_expected, 2)?,
            opponent_adjusted_win_rate: optional(
                clamp((over_expected + matches * 0.5) / matches, 0.0, 1.0),
                3,
            )?,
            average_opponent_rating: optional(
                tables.opponent_sum.num(league).unwrap_or(0.0) / matches,
                1,
            )?,
            international_matches: Bits(matches),
        })
    }

    fn record(&mut self, team: usize, won: bool) {
        let table = if won {
            &mut self.teams.wins
        } else {
            &mut self.teams.losses
        };
        let count = table.num(team).unwrap_or(0.0);
        table.set(team, count + 1.0);
        let form = push_form(self.teams.form.get(team), outcome(won), 5);
        self.teams.form.set(team, form);
    }

    fn add_factors(&mut self, team: usize, next: &Factors) {
        let current = self
            .teams
            .factor_sums
            .get(team)
            .copied()
            .unwrap_or(INITIAL_FACTORS);
        self.teams.factor_sums.set(
            team,
            Factors {
                context: Bits(current.context.0 + next.context.0),
                recency: Bits(current.recency.0 + next.recency.0),
                execution: Bits(current.execution.0 + next.execution.0),
                opponent: Bits(current.opponent.0 + next.opponent.0),
                league: Bits(current.league.0 + next.league.0),
            },
        );
        let count = self.teams.factor_count.num(team).unwrap_or(0.0);
        self.teams.factor_count.set(team, count + 1.0);
    }

    fn record_side_sample(&mut self, member: &Member) -> Vec<(String, SideSample)> {
        let blue_won = if member.sides[0].colour == Some(Colour::Blue) {
            Some(member.winner == 0)
        } else if member.sides[1].colour == Some(Colour::Blue) {
            Some(member.winner == 1)
        } else {
            None
        };
        let Some(blue_won) = blue_won else {
            return Vec::new();
        };
        let patch = if member.patch.is_empty() {
            "all"
        } else {
            member.patch.as_str()
        };
        let mut touched = Vec::with_capacity(2);
        for key in [patch, "all"] {
            let index = match self.side_samples.iter().position(|(name, _)| name == key) {
                Some(index) => index,
                None => {
                    self.side_samples.push((
                        key.to_owned(),
                        SideSample {
                            blue_wins: Bits(0.0),
                            total: Bits(0.0),
                        },
                    ));
                    self.side_samples.len() - 1
                }
            };
            let sample = &mut self.side_samples[index].1;
            *sample = SideSample {
                blue_wins: Bits(sample.blue_wins.0 + if blue_won { 1.0 } else { 0.0 }),
                total: Bits(sample.total.0 + 1.0),
            };
            touched.push((key.to_owned(), *sample));
        }
        touched
    }

    fn record_team_context(&mut self, member: &'f Member, [series, position, side]: [usize; 3]) {
        let team = member.sides[side].team;
        if !member.patch.is_empty() {
            self.teams.last_patch.set(team, member.patch.clone());
        }
        let Some(roster) = member.sides[side].roster.as_ref() else {
            return;
        };
        let Some(fingerprint) = fingerprint(roster).filter(|text| !text.is_empty()) else {
            return;
        };
        self.teams.last_roster.set(
            team,
            (
                Source::Member {
                    series,
                    member: position,
                    side,
                },
                roster,
            ),
        );
        self.teams.last_fingerprint.set(team, fingerprint);
    }

    fn finish(self, prepared: Option<Prepared>, series: Vec<SeriesTrail>) -> DateResult {
        let frame = self.frame;
        let teams = (0..frame.teams.len())
            .map(|team| self.teams.state(frame, team))
            .collect();
        let leagues = (0..frame.leagues.len())
            .map(|league| self.league_state(league))
            .collect();
        let commit = matches!(frame.start, Start::Date { .. }).then(|| {
            let members = || frame.series.iter().flat_map(|series| &series.members);
            let mut match_ids: Vec<_> = members().map(|member| member.match_id.clone()).collect();
            match_ids.sort_by(|left, right| compare_code_units(left, right));
            Commit {
                utc_date: frame.utc_date.clone(),
                match_ids,
                previous_match_id: members().last().map_or_else(String::new, |m| m.id.clone()),
            }
        });
        let Pass {
            teams: t,
            leagues: l,
            ..
        } = self;
        DateResult {
            utc_date: frame.utc_date.clone(),
            prepared,
            series,
            teams,
            leagues,
            side_samples: self.side_samples,
            inserted: Inserted {
                teams: TeamInsertions {
                    ratings: t.rating.inserted,
                    execution_ratings: t.execution.inserted,
                    uncertainties: t.uncertainty.inserted,
                    momentums: t.momentum.inserted,
                    roster_prior_offsets: t.roster_prior.inserted,
                    roster_continuity: t.continuity.inserted,
                    previous_display_ratings: t.previous_display.inserted,
                    wins: t.wins.inserted,
                    losses: t.losses.inserted,
                    forms: t.form.inserted,
                    factor_sums: t.factor_sums.inserted,
                    factor_counts: t.factor_count.inserted,
                    last_rosters: t.last_roster.inserted,
                    last_patches: t.last_patch.inserted,
                    last_roster_fingerprints: t.last_fingerprint.inserted,
                    latest_rating_updates: t.latest_update.inserted,
                    last_rated_dates: t.context.rated_date.inserted,
                    last_seasons: t.context.season.inserted,
                    last_splits: t.context.split.inserted,
                },
                leagues: LeagueInsertions {
                    scores: l.score.inserted,
                    previous_scores: l.previous_score.inserted,
                    wins: l.wins.inserted,
                    losses: l.losses.inserted,
                    expected_wins: l.expected_wins.inserted,
                    opponent_rating_sums: l.opponent_sum.inserted,
                    forms: l.form.inserted,
                    match_counts: l.match_count.inserted,
                    last_events: l.last_event.inserted,
                    last_updated: l.last_updated.inserted,
                    last_rated_dates: l.context.rated_date.inserted,
                    last_seasons: l.context.season.inserted,
                    last_splits: l.context.split.inserted,
                },
            },
            processed_match_count: Bits(self.processed),
            commit,
        }
    }
}

fn display(components: &Components) -> f64 {
    components.league_anchor.0
        + components.team_stable_offset.0
        + components.roster_prior_offset.0
        + components.momentum.0
        + components.context_adjustment.0
}
