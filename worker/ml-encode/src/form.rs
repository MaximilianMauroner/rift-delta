//! Port of `rift_ml.lake.history.FormStream` / `form_rows`: 30-day form, streaks, sessions and
//! a team-expectation residual from completed earlier matches. A match counts only once its
//! end precedes the next lobby's creation. Arithmetic is float64 in Python order.

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, VecDeque};

use crate::{EncodeError, Result};

pub const DAY_MS: i64 = 86_400_000;
pub const SESSION_MS: i64 = 7_200_000;

/// One `form_*` row (the `FORM` columns) for one player of one lobby.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct FormRow {
    pub games_30d: i64,
    pub wins_30d: i64,
    pub champ_games_30d: i64,
    pub champ_wins_30d: i64,
    pub days_since_champ: f64,
    pub hours_since_last: f64,
    pub streak: i64,
    pub session_losses: i64,
    pub residual: f64,
    pub rating: f64,
    pub rated_games: i64,
    pub last_end_ms: Option<i64>,
}

/// Input row of `form_rows`: `matches.parquet` columns.
#[derive(Debug, Clone)]
pub struct FormMatch {
    pub match_id: String,
    pub creation_ms: i64,
    pub end_ms: Option<i64>,
    pub puuids: Vec<Option<String>>,
    pub champions: Vec<Option<i64>>,
    pub blue_win: Option<bool>,
}

#[derive(Default)]
struct Form {
    window: VecDeque<(i64, Option<i64>, i64)>,
    wins_30d: i64,
    champ_30d: HashMap<Option<i64>, (i64, i64)>,
    champion_end: HashMap<Option<i64>, i64>,
    streak: i64,
    session_losses: i64,
    end: Option<i64>,
    residual: f64,
    rating: f64,
    rated: i64,
}

type Results = Vec<(u32, Option<i64>, i64, f64)>;

#[derive(Default)]
pub struct FormStream {
    /// Min-heap on `(end, match_id, start, seq)`; `seq` stands in for comparing result lists.
    pending: BinaryHeap<Reverse<(i64, String, i64, usize)>>,
    results: HashMap<usize, Results>,
    intern: HashMap<Option<String>, u32>,
    players: Vec<Form>,
    start: i64,
    seq: usize,
}

impl FormStream {
    pub fn new() -> Self {
        Self {
            start: -1,
            ..Self::default()
        }
    }

    #[inline]
    fn intern_player(&mut self, pid: &Option<String>) -> u32 {
        if let Some(&id) = self.intern.get(pid) {
            return id;
        }
        let id = self.players.len() as u32;
        self.intern.insert(pid.clone(), id);
        self.players.push(Form::default());
        id
    }

    pub fn observe(&mut self, m: &FormMatch) -> Result<Vec<FormRow>> {
        let start = m.creation_ms;
        if start < self.start {
            return Err(EncodeError::value("Matches must be chronological"));
        }
        self.start = start;
        while let Some(Reverse((finished, _, began, _))) = self.pending.peek() {
            if *finished >= start {
                break;
            }
            let (finished, began) = (*finished, *began);
            let Reverse((_, _, _, seq)) = self.pending.pop().expect("peeked");
            let results = self.results.remove(&seq).expect("pending results");
            self.finish(finished, began, results);
        }
        if m.puuids.len() != m.champions.len() {
            return Err(EncodeError::value(format!(
                "zip() argument 2 is {} than argument 1",
                if m.champions.len() < m.puuids.len() {
                    "shorter"
                } else {
                    "longer"
                }
            )));
        }
        let mut pids = Vec::with_capacity(m.puuids.len());
        let mut rows = Vec::with_capacity(m.puuids.len());
        for (pid, c) in m.puuids.iter().zip(&m.champions) {
            let id = self.intern_player(pid);
            pids.push(id);
            let a = &mut self.players[id as usize];
            while a.window.front().is_some_and(|w| w.0 < start - 30 * DAY_MS) {
                let (_, k, won) = a.window.pop_front().expect("front");
                a.wins_30d -= won;
                if let Some(entry) = a.champ_30d.get_mut(&k) {
                    entry.0 -= 1;
                    entry.1 -= won;
                    if entry.0 <= 0 {
                        a.champ_30d.remove(&k);
                    }
                }
            }
            let (champ_games, champ_wins) = a.champ_30d.get(c).copied().unwrap_or((0, 0));
            let in_session = a.end.is_some_and(|e| start - e < SESSION_MS);
            rows.push(FormRow {
                games_30d: a.window.len() as i64,
                wins_30d: a.wins_30d,
                champ_games_30d: champ_games,
                champ_wins_30d: champ_wins,
                days_since_champ: a
                    .champion_end
                    .get(c)
                    .map_or(-1.0, |&last| (start - last) as f64 / DAY_MS as f64),
                hours_since_last: a.end.map_or(-1.0, |e| (start - e) as f64 / 3_600_000.0),
                streak: a.streak,
                session_losses: if in_session { a.session_losses } else { 0 },
                residual: a.residual,
                rating: a.rating,
                rated_games: a.rated,
                last_end_ms: a.end,
            });
        }
        let mut red = 0.0f64;
        for &id in pids.iter().skip(5) {
            red += self.players[id as usize].rating;
        }
        let mut blue = 0.0f64;
        for &id in pids.iter().take(5) {
            blue += self.players[id as usize].rating;
        }
        let expected = 1.0 / (1.0 + (red - blue).exp());
        let blue_win = m.blue_win.unwrap_or(false);
        let results: Results = pids
            .into_iter()
            .zip(&m.champions)
            .enumerate()
            .map(|(i, (id, c))| {
                (
                    id,
                    *c,
                    i64::from(blue_win == (i < 5)),
                    if i < 5 { expected } else { 1.0 - expected },
                )
            })
            .collect();
        let end = m.end_ms.ok_or_else(|| {
            EncodeError::type_error("'<' not supported between instances of 'NoneType' and 'int'")
        })?;
        let seq = self.seq;
        self.seq += 1;
        self.results.insert(seq, results);
        self.pending
            .push(Reverse((end, m.match_id.clone(), start, seq)));
        Ok(rows)
    }

    fn finish(&mut self, end: i64, start: i64, results: Results) {
        for (id, c, won, expected) in results {
            let a = &mut self.players[id as usize];
            let surprise = won as f64 - expected;
            a.residual = 0.85 * a.residual + 0.15 * surprise;
            a.rating += 0.1 * surprise;
            a.rated += 1;
            a.window.push_back((end, c, won));
            a.wins_30d += won;
            let entry = a.champ_30d.entry(c).or_insert((0, 0));
            entry.0 += 1;
            entry.1 += won;
            a.champion_end.insert(c, end);
            a.streak = if won != 0 {
                a.streak.max(0) + 1
            } else {
                a.streak.min(0) - 1
            };
            let in_session = a.end.is_some_and(|e| start - e < SESSION_MS);
            a.session_losses = (if in_session { a.session_losses } else { 0 }) + (1 - won);
            a.end = Some(end);
        }
    }
}

/// `form_rows(matches, wanted)`: `matches` in chronological (stable creation_ms) order.
pub fn form_rows(
    matches: &[FormMatch],
    wanted: impl Fn(&str) -> bool,
) -> Result<HashMap<String, Vec<FormRow>>> {
    let mut stream = FormStream::new();
    let mut out = HashMap::new();
    for m in matches {
        let rows = stream.observe(m)?;
        if wanted(&m.match_id) {
            out.insert(m.match_id.clone(), rows);
        }
    }
    Ok(out)
}

/// `form_vector(row, start, champion_win_rate)` in float64.
pub fn form_vector(f: &FormRow, start: i64, champion_win_rate: f64) -> Result<[f64; 15]> {
    let Some(last) = f.last_end_ms else {
        return Ok([0.0; 15]);
    };
    if last >= start {
        return Err(EncodeError::value("Future form"));
    }
    if f.hours_since_last < 0.0 {
        return Err(EncodeError::value(
            "Form row has a previous game but no elapsed hours",
        ));
    }
    let games = f.games_30d;
    let champ = f.champ_games_30d;
    let rate = (f.wins_30d + 5) as f64 / (games + 10) as f64;
    Ok([
        1.0,
        (games as f64).ln_1p(),
        rate,
        (champ as f64).ln_1p(),
        (f.champ_wins_30d + 5) as f64 / (champ + 10) as f64,
        f64::from(u8::from(f.days_since_champ >= 0.0)),
        f.days_since_champ.max(0.0).ln_1p() / 6.0,
        f.hours_since_last.ln_1p() / 5.0,
        f.streak.clamp(0, 10) as f64 / 5.0,
        (-f.streak).clamp(0, 10) as f64 / 5.0,
        f.session_losses.min(10) as f64 / 5.0,
        f.residual,
        f.rating,
        (f.rated_games as f64).ln_1p() / 5.0,
        champion_win_rate - rate,
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lobby(id: &str, start: i64, end: i64, blue_win: bool) -> FormMatch {
        FormMatch {
            match_id: id.into(),
            creation_ms: start,
            end_ms: Some(end),
            puuids: (0..10).map(|p| Some(format!("p{p}"))).collect(),
            champions: (0..10).map(Some).collect(),
            blue_win: Some(blue_win),
        }
    }

    #[test]
    fn counts_only_finished_matches() {
        let hour = 3_600_000;
        let matches = [
            lobby("a", 0, hour, true),
            lobby("b", hour / 2, 2 * hour, false),
            lobby("c", 3 * hour, 4 * hour, true),
        ];
        let rows = form_rows(&matches, |_| true).unwrap();
        // "a" has not finished when "b" starts.
        assert_eq!(rows["b"][0].games_30d, 0);
        let c = &rows["c"][0];
        assert_eq!((c.games_30d, c.wins_30d), (2, 1));
        assert_eq!(c.streak, -1);
        assert_eq!(c.session_losses, 1);
        assert_eq!(c.last_end_ms, Some(2 * hour));
        assert_eq!(c.hours_since_last, 1.0);
        // The loss was expected at 0.5, after a win expected at 0.5: ratings cancel, form does not.
        assert_eq!(c.rating, 0.0);
        assert!(c.residual < 0.0 && rows["c"][5].residual > 0.0);
        assert!(form_vector(c, 2 * hour, 0.5).is_err());
    }
}
