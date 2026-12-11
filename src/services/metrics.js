import client from '@prometheus-io/client';
import { registry } from './metricsRegistry.js';
import { query } from '../db/index.js';
import { getJobHealth } from './healthState.js';
import { currentSeason } from './season.js';
import { getCurrentWeek } from './schedule.js';
import { isDeadGame } from './gameStatus.js';

export { registry };

// Scraped from /metrics, which is unauthenticated: only process stats, job
// timestamps, a database up/down flag and pool counts live here. Error text
// stays in the logs.
//
// The registry and the app-incremented HTTP/ESPN metrics live in
// metricsRegistry.js (db-free); this module adds the gauges read from the
// database at scrape time. None of the collectors here may call ESPN — a
// scrape must never hit an external feed. A failed read leaves its gauge
// absent rather than failing the whole scrape (database_up reports it).

new client.Gauge({
  name: 'big10survivor_database_up',
  help: '1 when SQLite answers a SELECT 1, 0 when it does not',
  registers: [registry],
  collect() {
    try {
      query('SELECT 1');
      this.set(1);
    } catch {
      this.set(0);
    }
  },
});

// Per pod and in memory (see healthState.js), so a restart forgets them until the next run.
// The label is `task`, not `job`: Prometheus stamps the scrape target's own
// `job` label on everything it scrapes, so an app-emitted `job` label would
// arrive renamed to `exported_job`. `task` keeps the app's label intact.
const jobGauge = (name, help, value) => new client.Gauge({
  name,
  help,
  labelNames: ['task'],
  registers: [registry],
  collect() {
    this.reset();
    for (const [task, state] of Object.entries(getJobHealth())) {
      const v = value(state);
      if (v != null) this.set({ task }, v);
    }
  },
});

const seconds = iso => (iso ? new Date(iso).getTime() / 1000 : null);

jobGauge('big10survivor_job_last_success_timestamp_seconds',
  'Unix time of the last successful run of a background job (per pod)', s => seconds(s.lastSuccessAt));
jobGauge('big10survivor_job_last_error_timestamp_seconds',
  'Unix time of the last failed run of a background job (per pod)', s => seconds(s.lastErrorAt));
// 1 when the latest attempt succeeded, 0 when it failed; absent until the job has run once.
jobGauge('big10survivor_job_last_run_ok',
  '1 when the most recent run of a background job succeeded, 0 when it failed (per pod)', s => {
    if (!s.lastSuccessAt && !s.lastErrorAt) return null;
    return s.lastErrorAt && (!s.lastSuccessAt || s.lastErrorAt > s.lastSuccessAt) ? 0 : 1;
  });

// --- Pool and season gauges ---
// Cheap COUNT(*) queries at scrape time, so they never reach ESPN. "Current"
// is the app's own answer — the season from the seasons table, the week from
// the games table — so a season that stops advancing shows as a flat line.

// Runs a gauge read, turning a failure into an absent gauge instead of a
// failed scrape.
function readPool(fn) {
  try {
    return fn();
  } catch (err) {
    console.error('Metrics: pool read failed:', err.message);
    return null;
  }
}

// The current week the app would serve picks for: the earliest week with an
// open game, falling back to the newest week on record. Null until the season
// has any games, so the week-keyed gauges stay absent instead of reporting a
// week that does not exist.
function currentWeek(season) {
  const { rows } = query('SELECT COUNT(*) AS n FROM games WHERE season = $1', [season]);
  if (rows[0].n === 0) return null;
  return getCurrentWeek(season);
}

new client.Gauge({
  name: 'big10survivor_users_registered',
  help: 'Registered users',
  registers: [registry],
  collect() {
    this.remove();
    const n = readPool(() => query('SELECT COUNT(*) AS n FROM users').rows[0].n);
    if (n != null) this.set(n);
  },
});

// Alive vs eliminated players for the current season (season_entries).
for (const [name, help, eliminated] of [
  ['big10survivor_players_alive', 'Players still alive in the current season', 0],
  ['big10survivor_players_eliminated', 'Players eliminated in the current season', 1],
]) {
  new client.Gauge({
    name,
    help,
    registers: [registry],
    collect() {
      this.remove();
      const n = readPool(() => query(
        'SELECT COUNT(*) AS n FROM season_entries WHERE season = $1 AND is_eliminated = $2',
        [currentSeason(), eliminated]
      ).rows[0].n);
      if (n != null) this.set(n);
    },
  });
}

new client.Gauge({
  name: 'big10survivor_current_season',
  help: 'Season of the newest row in the seasons table; absent before a season row exists',
  registers: [registry],
  collect() {
    this.remove();
    const season = readPool(() => currentSeason());
    if (season != null) this.set(season);
  },
});

new client.Gauge({
  name: 'big10survivor_current_week',
  help: 'Current week from the games table (earliest week with an open game); a value that stops advancing in season means seeding is stuck. Absent until the season has games',
  registers: [registry],
  collect() {
    this.remove();
    const week = readPool(() => currentWeek(currentSeason()));
    if (week != null) this.set(week);
  },
});

new client.Gauge({
  name: 'big10survivor_picks_current_week',
  help: 'Picks made for the current week; absent until the season has games',
  registers: [registry],
  collect() {
    this.remove();
    const n = readPool(() => {
      const season = currentSeason();
      const week = currentWeek(season);
      if (week == null) return null;
      return query('SELECT COUNT(*) AS n FROM picks WHERE season = $1 AND week_number = $2', [season, week]).rows[0].n;
    });
    if (n != null) this.set(n);
  },
});

// Picks lock at each game's own kickoff, so the gauge is present while any
// game of the week can still be picked (not dead, not kicked off) and absent
// once every game has kicked off — from then on the app's own job eliminates
// players with no picks. It counts alive players with no pick for the week;
// a voided pick (a cancelled game) means the week is out of reach for good,
// and the app never eliminates those players for missing it, so neither does
// this gauge.
new client.Gauge({
  name: 'big10survivor_picks_missing_before_lock',
  help: 'Alive players with no pick yet for the current week; present only while a game of the week has not kicked off',
  registers: [registry],
  collect() {
    this.remove();
    const n = readPool(() => {
      const season = currentSeason();
      const week = currentWeek(season);
      if (week == null) return null;
      const { rows: games } = query(
        'SELECT commence_time, status FROM games WHERE season = $1 AND week_number = $2',
        [season, week]
      );
      const nowMs = Date.now();
      const pickable = games.some(g => !isDeadGame(g.status) && Date.parse(g.commence_time) > nowMs);
      if (!pickable) return null;
      return query(
        `SELECT COUNT(*) AS n
         FROM season_entries e
         WHERE e.season = $1 AND e.is_eliminated = 0
           AND NOT EXISTS (SELECT 1 FROM picks p WHERE p.user_id = e.user_id AND p.season = $1 AND p.week_number = $2)
           AND NOT EXISTS (SELECT 1 FROM voided_picks v WHERE v.user_id = e.user_id AND v.season = $1 AND v.week_number = $2)`,
        [season, week]
      ).rows[0].n;
    });
    if (n != null) this.set(n);
  },
});
