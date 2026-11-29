import cron from 'node-cron';
import { query } from '../db/index.js';
import { fetchLiveScores } from '../services/espn.js';
import { calculateResult } from '../services/results.js';
import { currentSeason } from '../services/schedule.js';
import { getChampion, reinstateChampion } from '../services/season.js';

async function updateScores() {
  try {
    // Get all games that are not yet complete, and poll ESPN for their
    // live scores. This is best-effort: skipped entirely once every game
    // in the DB is already complete (e.g. after the season ends, or a
    // pick gets manually backfilled onto an old game with no other
    // active games left) — but pending-pick resolution below must NOT
    // be gated on this, or picks on already-complete games would never
    // resolve in that situation.
    const season = currentSeason();
    const { rows: activeGames } = query(
      `SELECT * FROM games WHERE season = $1 AND status != 'complete'`,
      [season]
    );

    if (activeGames.length > 0) {
      const espnIds = activeGames.map(g => g.espn_id);
      const liveScores = await fetchLiveScores(espnIds, season);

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
    }

    // Now resolve pending picks for completed games
    const { rows: pendingPicks } = query(
      `SELECT p.*, g.home_score, g.away_score, g.status as game_status
       FROM picks p
       JOIN games g ON p.game_id = g.id
       WHERE p.result = 'pending' AND g.status = 'complete'`
    );

    const resolvedWeeks = new Set();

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
    for (const weekKey of resolvedWeeks) {
      const [season, weekNumber] = weekKey.split('-').map(Number);
      await checkEliminations(season, weekNumber);
    }

    // Also eliminate anyone still active who never submitted a pick, once
    // every game in their week has kicked off (so there's no chance left to).
    checkMissingPicks(season);

    // The last one standing has nothing left to play for, so undo anything
    // recorded against them since they won.
    reinstateChampion(season);
  } catch (err) {
    console.error('Score updater error:', err);
  }
}

async function checkEliminations(season, weekNumber) {
  // Find users who have a loss this week and aren't already eliminated
  const { rows: losers } = query(
    `SELECT DISTINCT p.user_id
     FROM picks p
     WHERE p.week_number = $1
       AND p.season = $2
       AND p.result = 'loss'
       AND p.user_id IN (
         SELECT user_id FROM season_entries WHERE season = $2 AND is_eliminated = 0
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
// (which only looks at losses on existing pick rows). Once the last game of a
// week has kicked off, nobody can submit a pick for it anymore, so any active
// user with zero picks for that week has effectively picked nothing and is out.
function checkMissingPicks(season) {
  const { rows: weeks } = query(
    `SELECT week_number, MAX(commence_time) AS last_kickoff
     FROM games
     WHERE season = $1
     GROUP BY week_number
     ORDER BY week_number`,
    [season]
  );

  const now = new Date();

  for (const week of weeks) {
    if (new Date(week.last_kickoff) > now) continue; // still time to pick
    if (getChampion(season, now) !== null) return; // pool already won

    const { rows: missing } = query(
      `SELECT user_id AS id FROM season_entries
       WHERE season = $2 AND is_eliminated = 0
         AND user_id NOT IN (
           SELECT DISTINCT user_id FROM picks WHERE week_number = $1 AND season = $2
         )`,
      [week.week_number, season]
    );

    for (const user of missing) {
      query(
        `UPDATE season_entries SET is_eliminated = 1, eliminated_week = $1
         WHERE user_id = $2 AND season = $3`,
        [week.week_number, user.id, season]
      );
      console.log(`User ${user.id} auto-eliminated for not picking in week ${week.week_number}`);
    }
  }
}

export function startScoreUpdater() {
  // Run every 5 minutes
  cron.schedule('*/5 * * * *', () => {
    updateScores();
  });
  console.log('Score updater started (every 5 minutes)');
}
