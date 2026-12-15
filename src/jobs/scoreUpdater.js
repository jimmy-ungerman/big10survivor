import cron from 'node-cron';
import { query, transaction } from '../db/index.js';
import { fetchLiveScores } from '../services/espn.js';
import { calculateResult } from '../services/results.js';
import { currentSeason } from '../services/schedule.js';
import { getChampion, reinstateChampion } from '../services/season.js';
import { voidPicksOnCancelledGames } from '../services/cancelledGames.js';
import { recordJobSuccess, recordJobFailure } from '../services/healthState.js';

// The run in progress, if any. ESPN can be slow (each week it asks for can take
// its full timeout), so a run may still be going when the next 5-minute tick
// fires; overlapping runs would write the same games and picks twice.
let inFlight = null;

// `fetchScores` is injectable so tests can run this without calling ESPN.
export function updateScores(options = {}) {
  if (inFlight) {
    console.log('Score updater: previous run still in progress, skipping this tick');
    return inFlight;
  }
  inFlight = runUpdate(options).finally(() => { inFlight = null; });
  return inFlight;
}

// Resolves when no update is running (used on shutdown).
export const scoreUpdaterIdle = () => inFlight ?? Promise.resolve();

// ESPN is only asked about games that can be changing: in progress, or starting
// within the lead time, or past their kickoff but not yet marked live. The lead is
// hours, not minutes, because a postponement or cancellation is announced well before
// kickoff and a player who picked that game needs to hear about it in time to pick
// again; anything announced earlier is caught by the daily schedule refresh. A game
// 24 hours past kickoff that still isn't final is left to that refresh too, so a game
// ESPN stopped reporting can't be polled forever. A postponed game uses the same
// window, so one that resumes the same day (a weather delay, say) is seen; a game
// postponed to another day isn't asked about until it is near, and the refresh
// notices the new date. Cancelled games stay out: they never come back.
export const POLL_LEAD_MS = 3 * 60 * 60 * 1000;
export const POLL_GIVE_UP_MS = 24 * 60 * 60 * 1000;

async function runUpdate({ fetchScores = fetchLiveScores, now = () => new Date() } = {}) {
  try {
    // Poll ESPN for the live scores of the games that can be changing right now.
    // This is best-effort, and skipped entirely on a day with nothing live or about
    // to start, but pending-pick resolution below must NOT be gated on it, or picks
    // on already-complete games would never resolve in that situation.
    const season = currentSeason();
    const nowMs = now().getTime();
    const { rows: candidates } = query(
      `SELECT espn_id, week_number, status, commence_time FROM games
       WHERE season = $1 AND status IN ('scheduled', 'in_progress', 'postponed')`,
      [season]
    );
    const activeGames = candidates.filter(g => {
      const kickoff = Date.parse(g.commence_time);
      const startsSoon = !(kickoff > nowMs + POLL_LEAD_MS); // also true for a kickoff time we can't read
      return (g.status === 'in_progress' || startsSoon) && !(nowMs - kickoff > POLL_GIVE_UP_MS);
    });

    if (activeGames.length > 0) {
      const espnIds = activeGames.map(g => g.espn_id);
      // Only the weeks those games are in, not the whole season.
      const weeks = [...new Set(activeGames.map(g => g.week_number))].sort((a, b) => a - b);
      const liveScores = await fetchScores(espnIds, season, { weeks });

      // One commit for the whole poll, not one per game.
      transaction(() => {
        for (const scoreData of liveScores) {
          query(
            `UPDATE games SET
              status = $1,
              home_score = $2,
              away_score = $3,
              updated_at = CURRENT_TIMESTAMP
             WHERE espn_id = $4`,
            [scoreData.status, scoreData.homeScore, scoreData.awayScore, scoreData.espnId]
          );
        }
      });
    }

    // Picks on a cancelled game can never resolve — remove them first so they
    // aren't mistaken for missing picks below.
    voidPicksOnCancelledGames();

    // Now resolve pending picks for completed games
    const { rows: pendingPicks } = query(
      `SELECT p.*, g.home_score, g.away_score, g.status as game_status
       FROM picks p
       JOIN games g ON p.game_id = g.id
       WHERE p.result = 'pending' AND g.status = 'complete'`
    );

    const resolvedWeeks = new Set();

    // The results and the eliminations they cause commit together. Eliminations are
    // worked out only from picks resolved in this run, and a resolved pick is never
    // looked at again, so if the results were kept and the eliminations failed, those
    // losses would never be applied and the players would stay in the pool. Done as
    // one unit, a failure puts the picks back to pending and the next poll retries.
    transaction(() => {
      for (const pick of pendingPicks) {
        const result = calculateResult(pick, {
          status: pick.game_status,
          home_score: pick.home_score,
          away_score: pick.away_score,
        });

        if (result !== 'pending') {
          query(
            `UPDATE picks SET result = $1 WHERE id = $2`,
            [result, pick.id]
          );
          resolvedWeeks.add(`${pick.season}-${pick.week_number}`);
        }
      }

      // Check for eliminations after resolving picks
      applyEliminations(season, resolvedWeeks);
    });

    // The last one standing has nothing left to play for, so undo anything
    // recorded against them since they won.
    reinstateChampion(season);
    recordJobSuccess('scores');
  } catch (err) {
    console.error('Score updater error:', err);
    recordJobFailure('scores');
  }
}

// Applies losses and missed picks one week at a time, oldest first. A run that
// catches up on several weeks must settle an earlier week before a later one can
// decide the champion.
// All of it commits together: a run is never left with some weeks' eliminations
  // applied and a later week's not.
export function applyEliminations(season, resolvedWeeks, now = new Date()) {
  return transaction(() => applyEliminationsInTransaction(season, resolvedWeeks, now));
}

function applyEliminationsInTransaction(season, resolvedWeeks, now) {
  // Picks resolved for any other season have no champion to protect.
  for (const weekKey of resolvedWeeks) {
    const [pickSeason, weekNumber] = weekKey.split('-').map(Number);
    if (pickSeason !== season) checkEliminations(pickSeason, weekNumber);
  }

  const { rows: weeks } = query(
    `SELECT week_number, MAX(commence_time) AS last_kickoff,
            MAX(CASE WHEN status != 'cancelled' THEN commence_time END) AS last_pickable_kickoff
     FROM games
     WHERE season = $1
     GROUP BY week_number
     ORDER BY week_number`,
    [season]
  );

  for (const week of weeks) {
    if (getChampion(season, now) !== null) return; // pool already won
    if (resolvedWeeks.has(`${season}-${week.week_number}`)) {
      checkEliminations(season, week.week_number);
    }
    // Once every game in the week has kicked off there's no chance left to pick.
    if (new Date(week.last_kickoff) <= now) {
      // A cancelled game's listed kickoff never offered a chance to pick, so a
      // late joiner's cutoff is the last game that could be picked.
      eliminateMissingPicks(season, week.week_number, week.last_pickable_kickoff ?? week.last_kickoff);
    }
  }
}

function checkEliminations(season, weekNumber) {
  // Find users who have a loss this week and aren't already out by then. A late
  // result can move an elimination to an earlier week than first recorded.
  const { rows: losers } = query(
    `SELECT DISTINCT p.user_id
     FROM picks p
     WHERE p.week_number = $1
       AND p.season = $2
       AND p.result = 'loss'
       AND p.user_id IN (
         SELECT user_id FROM season_entries
         WHERE season = $2 AND (is_eliminated = 0 OR eliminated_week > $1)
       )`,
    [weekNumber, season]
  );

  for (const loser of losers) {
    // Make sure all their picks for this week are settled (no pending)
    const { rows: pendingPicks } = query(
      `SELECT id FROM picks
       WHERE user_id = $1 AND week_number = $2 AND season = $3 AND result = 'pending'`,
      [loser.user_id, weekNumber, season]
    );

    if (pendingPicks.length === 0) {
      // All picks settled and at least one loss — eliminate
      query(
        `UPDATE season_entries SET is_eliminated = 1, eliminated_week = $1
         WHERE user_id = $2 AND season = $3`,
        [weekNumber, loser.user_id, season]
      );
      console.log(`User ${loser.user_id} eliminated in week ${weekNumber}`);
    }
  }
}

// A player who never submits a pick for a week isn't caught by checkEliminations
// (which only looks at losses on existing pick rows). Any active user with zero
// picks for a week that has fully kicked off has effectively picked nothing.
// Players who joined after the week's last kickoff (the admin can add them late)
// never had a chance to pick, so that week doesn't count against them.
function eliminateMissingPicks(season, weekNumber, lastKickoff) {
  const { rows: missing } = query(
    `SELECT user_id AS id FROM season_entries
     WHERE season = $2 AND is_eliminated = 0
       AND julianday(joined_at) <= julianday($3)
       AND user_id NOT IN (
         SELECT DISTINCT user_id FROM picks WHERE week_number = $1 AND season = $2
       )
       AND user_id NOT IN (
         SELECT user_id FROM voided_picks WHERE week_number = $1 AND season = $2
       )`,
    [weekNumber, season, lastKickoff]
  );

  for (const user of missing) {
    query(
      `UPDATE season_entries SET is_eliminated = 1, eliminated_week = $1
       WHERE user_id = $2 AND season = $3`,
      [weekNumber, user.id, season]
    );
    console.log(`User ${user.id} auto-eliminated for not picking in week ${weekNumber}`);
  }
}

export function startScoreUpdater() {
  // Run every 5 minutes
  const task = cron.schedule('*/5 * * * *', () => {
    updateScores();
  });
  console.log('Score updater started (every 5 minutes)');
  return { stop: () => task.stop(), idle: scoreUpdaterIdle };
}
