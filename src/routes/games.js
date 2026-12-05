import { Router } from 'express';
import { query } from '../db/index.js';
import { requireAdmin } from '../middleware/auth.js';
import { isBigTenTeam, normalizeBigTenName } from '../services/espn.js';
import { currentSeason, seasonIsSeeded, seedSchedule, getCurrentWeek } from '../services/schedule.js';

// The daily seeder (services/schedule.js) normally keeps every week populated.
// These are the request-path fallbacks: a cold start before the cron's first run,
// or a future week ESPN hadn't fully scheduled at the last seed. Every attempt
// is throttled — including the "season has no games" case, which used to bypass
// the throttle and refetch on every request while ESPN had nothing to return.
const UNSEEDED_RETRY_MS = 60 * 1000;
const MISSING_WEEK_RETRY_MS = 10 * 60 * 1000;

export function createGamesRouter({ seed = seedSchedule, now = Date.now } = {}) {
const router = Router();
let lastAttempt = -Infinity;
let pending = null;

// Requests that arrive while a seed is running wait for it (so they read the
// games it adds, not an empty table); the cooldown only applies when nothing is
// running. The attempt is stamped before awaiting, so a burst starts one seed.
function maybeSeed(season, retryAfterMs) {
  if (pending) return pending;
  if (now() - lastAttempt < retryAfterMs) return Promise.resolve();
  lastAttempt = now();
  pending = Promise.resolve(seed(season)).finally(() => { pending = null; });
  return pending;
}

function enrichGame(g) {
  return {
    ...g,
    home_is_big_ten: isBigTenTeam(g.home_team),
    away_is_big_ten: isBigTenTeam(g.away_team),
    home_big_ten_name: normalizeBigTenName(g.home_team),
    away_big_ten_name: normalizeBigTenName(g.away_team),
  };
}

function weekGames(week, season) {
  return query(
    'SELECT * FROM games WHERE week_number = $1 AND season = $2 ORDER BY commence_time ASC',
    [week, season]
  ).rows;
}

// Current week's games — served straight from the DB, no ESPN call in the request path.
router.get('/', async (req, res) => {
  try {
    const season = currentSeason();
    if (!seasonIsSeeded(season)) await maybeSeed(season, UNSEEDED_RETRY_MS);

    let week = getCurrentWeek(season);
    let games = weekGames(week, season);

    // A future week ESPN hadn't scheduled yet at the last seed — try once more.
    if (games.length === 0) {
      await maybeSeed(season, MISSING_WEEK_RETRY_MS);
      week = getCurrentWeek(season);
      games = weekGames(week, season);
    }

    res.json({ games: games.map(enrichGame), week, season });
  } catch (err) {
    console.error('Games route error:', err);
    res.status(500).json({ error: 'Failed to fetch games' });
  }
});

// Full season schedule for the planning sheet — also straight from the DB.
router.get('/schedule', async (req, res) => {
  try {
    const season = currentSeason();
    if (!seasonIsSeeded(season)) await maybeSeed(season, UNSEEDED_RETRY_MS);

    const { rows: games } = query(
      'SELECT * FROM games WHERE season = $1 ORDER BY week_number ASC, commence_time ASC',
      [season]
    );

    const schedule = {};
    for (const g of games) {
      (schedule[g.week_number] ||= []).push({
        espnId: g.espn_id,
        homeTeam: g.home_team,
        awayTeam: g.away_team,
        homeAbbr: g.home_abbr,
        awayAbbr: g.away_abbr,
        homeRank: g.home_rank,
        awayRank: g.away_rank,
        commenceTime: g.commence_time,
        status: g.status,
        homeScore: g.home_score,
        awayScore: g.away_score,
      });
    }

    res.json({ season, schedule });
  } catch (err) {
    console.error('Schedule route error:', err);
    res.status(500).json({ error: 'Failed to fetch schedule' });
  }
});

// Force a re-seed from ESPN (refreshes rankings, kickoff times, scores).
// Admin only: each call makes a dozen outbound ESPN requests.
router.post('/refresh', requireAdmin, async (req, res) => {
  try {
    const count = await seed(currentSeason());
    res.json({ ok: true, upserted: count });
  } catch (err) {
    console.error('Schedule refresh error:', err);
    res.status(500).json({ error: 'Failed to refresh schedule' });
  }
});

return router;
}

export default createGamesRouter();
