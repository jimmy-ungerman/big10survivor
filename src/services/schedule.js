import cron from 'node-cron';
import { recordJobSuccess, recordJobFailure } from './healthState.js';
import { query, transaction } from '../db/index.js';
import { REGULAR_SEASON_WEEKS } from '../config.js';
import { getFullSchedule } from './espn.js';
import { currentSeason } from './season.js';
import { OPEN_GAME_SQL } from './gameStatus.js';

export { currentSeason };

export function seasonIsSeeded(season) {
  const { rows } = query('SELECT COUNT(*) AS n FROM games WHERE season = $1', [season]);
  return rows[0].n > 0;
}

// Upsert a single parsed ESPN event. Games are keyed by espn_id (UNIQUE), so this
// is idempotent. Unlike the old /games route, ranks are updated unconditionally so
// a team dropping out of the AP Top 25 is reflected, not just first-time backfill.
function upsertGame(event, week, season) {
  // One statement, so two overlapping seeds can't both pass a SELECT and then
  // collide on the UNIQUE espn_id. The row keeps its id, so picks stay attached.
  query(
    `INSERT INTO games
       (espn_id, home_team, away_team, home_abbr, away_abbr, week_number, season, commence_time, status, home_score, away_score, home_rank, away_rank)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT(espn_id) DO UPDATE SET
       home_team = excluded.home_team, away_team = excluded.away_team,
       home_abbr = excluded.home_abbr, away_abbr = excluded.away_abbr,
       week_number = excluded.week_number, commence_time = excluded.commence_time,
       status = excluded.status, home_score = excluded.home_score, away_score = excluded.away_score,
       home_rank = excluded.home_rank, away_rank = excluded.away_rank,
       updated_at = CURRENT_TIMESTAMP`,
    [
      event.espnId, event.homeTeam, event.awayTeam,
      event.homeAbbr, event.awayAbbr,
      week, season, event.commenceTime,
      event.status, event.homeScore, event.awayScore,
      event.homeRank, event.awayRank,
    ]
  );
}

// The schedule could not be (fully) loaded from ESPN. Its message names only
// weeks and seasons, so it is safe to show an admin; other errors may not be.
export class IncompleteScheduleError extends Error {}

// Seeds already running, by season (and strictness). A second caller (a request,
// the daily cron, an admin refresh) joins the run in progress instead of hitting
// ESPN again.
const inFlight = new Map();

// Pull every Big Ten game for the whole season from ESPN (weeks fetched in
// parallel) and upsert into the games table. Safe to run repeatedly — it also
// refreshes AP rankings and firms up kickoff times as ESPN updates them.
// If some weeks couldn't be loaded the rest is still stored, with a warning,
// unless `strict` is set, in which case nothing is stored and it throws (used
// when opening a season, which must not start on a schedule with holes).
// `fetchSchedule` is injectable so tests don't call ESPN.
export function seedSchedule(season = currentSeason(), { fetchSchedule = getFullSchedule, strict = false } = {}) {
  const key = `${season}:${strict}`;
  if (inFlight.has(key)) return inFlight.get(key);
  // Only the current season's seed counts toward the global `seeding` job health.
  const tracked = season === currentSeason();
  const run = runSeed(season, fetchSchedule, strict)
    .then(
      count => { if (tracked) recordJobSuccess('seeding'); return count; },
      err => { if (tracked) recordJobFailure('seeding'); throw err; },
    )
    .finally(() => inFlight.delete(key));
  inFlight.set(key, run);
  return run;
}

async function runSeed(season, fetchSchedule, strict) {
  const { schedule, failedWeeks = [] } = await fetchSchedule(season, REGULAR_SEASON_WEEKS);

  // Every week failed: ESPN was unreachable, which is not the same as a season
  // with no games. Fail loudly so a refresh doesn't report success.
  if (failedWeeks.length >= REGULAR_SEASON_WEEKS) {
    throw new IncompleteScheduleError(`ESPN could not be reached for the ${season} schedule`);
  }
  if (failedWeeks.length > 0) {
    const message = `ESPN failed to load week${failedWeeks.length > 1 ? 's' : ''} ${failedWeeks.join(', ')} of the ${season} schedule`;
    if (strict) throw new IncompleteScheduleError(message);
    console.warn(`Schedule seeder: ${message}; keeping the weeks that loaded.`);
  }

  // One unit, and one commit instead of one per game: a game that can't be stored
  // leaves none of the others behind.
  let count = 0;
  const weeks = Object.keys(schedule).map(Number).sort((a, b) => a - b);
  transaction(() => {
    for (const week of weeks) {
      for (const event of schedule[week]) {
        upsertGame(event, week, season);
        count++;
      }
    }
  });

  if (count > 0) {
    console.log(`Schedule seeder: upserted ${count} games for ${season}`);
  } else {
    console.warn(`Schedule seeder: ESPN returned no games for ${season}`);
  }
  return count;
}

// Derive the active week straight from the DB — no ESPN round-trips. The current
// week is the earliest week that still has an open game (postponed and cancelled
// games don't hold a week open); once nothing is open we fall back to the last
// week on record.
export function getCurrentWeek(season) {
  const { rows: active } = query(
    `SELECT MIN(week_number) AS wk FROM games
     WHERE season = $1 AND ${OPEN_GAME_SQL}`,
    [season]
  );
  if (active[0]?.wk != null) return active[0].wk;

  const { rows: last } = query(
    'SELECT MAX(week_number) AS wk FROM games WHERE season = $1',
    [season]
  );
  return last[0]?.wk ?? 1;
}

// Resolves when no seed is running (used on shutdown, so a seed that is waiting
// on ESPN is allowed to finish writing before the database is closed).
export const seedIdle = () => Promise.allSettled([...inFlight.values()]);

export function startScheduleSeeder() {
  // Seed once on boot (non-blocking) so a fresh deploy mid-week has data.
  seedSchedule().catch(err => console.error('Startup schedule seed failed:', err));

  // Refresh daily at 09:00 UTC (~04:00–05:00 ET) — picks up the new AP poll and
  // any kickoff-time changes ESPN firms up as game weeks approach.
  const task = cron.schedule('0 9 * * *', () => {
    seedSchedule().catch(err => console.error('Scheduled schedule seed failed:', err));
  });
  console.log('Schedule seeder started (daily at 09:00 UTC)');
  return { stop: () => task.stop(), idle: seedIdle };
}
