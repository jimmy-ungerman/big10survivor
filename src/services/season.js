import { query } from '../db/index.js';
import { REGULAR_SEASON_WEEKS } from '../config.js';

// The current season is the newest row in `seasons`, which only changes when an
// admin opens the next one — never just because the calendar year rolled over.
export function getSeasonRow() {
  return query('SELECT * FROM seasons ORDER BY year DESC LIMIT 1').rows[0];
}

export function currentSeason() {
  return getSeasonRow().year;
}

// Over once every week is loaded and every game is final. A week ESPN failed to
// return has no rows yet, so without the week count a partly loaded schedule
// would look finished. The calendar check covers a cancelled game that
// never reaches "complete", which would otherwise block opening the next season.
export function isSeasonOver(year, now = new Date()) {
  if (now.getFullYear() > year) return true;
  const { rows } = query(
    `SELECT COUNT(DISTINCT week_number) AS weeks, SUM(status != 'complete') AS unfinished
     FROM games WHERE season = $1`,
    [year]
  );
  return rows[0].weeks >= REGULAR_SEASON_WEEKS && rows[0].unfinished === 0;
}

// Whoever is still alive wins; several survivors share it. If everyone went out,
// the players who lasted longest do — which also covers a champion who stopped
// picking after winning and was auto-eliminated.
export function getWinners(year) {
  const { rows } = query(
    `SELECT u.username, u.full_name, e.is_eliminated, e.eliminated_week
     FROM season_entries e JOIN users u ON u.id = e.user_id
     WHERE e.season = $1
     ORDER BY u.username ASC`,
    [year]
  );
  let winners = rows.filter(r => !r.is_eliminated);
  if (winners.length === 0) {
    const lastWeek = Math.max(...rows.map(r => r.eliminated_week));
    winners = rows.filter(r => r.eliminated_week === lastWeek);
  }
  return winners.map(r => r.full_name || r.username);
}

// Week 1's last kickoff. After it nobody can submit a week 1 pick, so a new
// entry would be eliminated straight away. Undefined until week 1 is loaded.
export function lastEntryTime(year) {
  const { rows } = query(
    'SELECT commence_time FROM games WHERE season = $1 AND week_number = 1',
    [year]
  );
  if (rows.length === 0) return undefined;
  return new Date(Math.max(...rows.map(r => Date.parse(r.commence_time))));
}

export function getSeasonState(now = new Date()) {
  const row = getSeasonRow();
  const over = isSeasonOver(row.year, now);
  // The admin's deadline, capped in case it (or a moved kickoff) lands too late.
  const cutoff = lastEntryTime(row.year);
  let closesAt = row.registration_closes_at;
  if (cutoff && cutoff < new Date(closesAt)) closesAt = cutoff.toISOString();
  return {
    year: row.year,
    entryFee: row.entry_fee,
    closesAt,
    over,
    winners: over ? getWinners(row.year) : [],
    registrationOpen: !over && now < new Date(closesAt),
  };
}

// A player's participation in one season; undefined if they aren't playing.
export function getEntry(userId, season) {
  return query(
    'SELECT * FROM season_entries WHERE user_id = $1 AND season = $2',
    [userId, season]
  ).rows[0];
}

export function addEntry(userId, season, { isPaid = false } = {}) {
  query(
    `INSERT INTO season_entries (user_id, season, is_paid) VALUES ($1, $2, $3)
     ON CONFLICT(user_id, season) DO NOTHING`,
    [userId, season, isPaid ? 1 : 0]
  );
}

// The user object the client works with: account fields plus this season's status.
export function userPayload(user) {
  const season = getSeasonState();
  const entry = getEntry(user.id, season.year);
  return {
    id: user.id,
    username: user.username,
    fullName: user.full_name,
    isAdmin: user.is_admin === 1,
    mustChangePassword: user.must_change_password === 1,
    joined: !!entry,
    isEliminated: entry?.is_eliminated === 1,
    eliminatedWeek: entry?.eliminated_week ?? null,
    season,
  };
}
