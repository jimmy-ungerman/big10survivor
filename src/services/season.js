import { query } from '../db/index.js';
import { REGULAR_SEASON_WEEKS } from '../config.js';
import { hasVoidedPick } from './cancelledGames.js';

// The current season is the newest row in `seasons`, which only changes when an
// admin opens the next one — never just because the calendar year rolled over.
export function getSeasonRow() {
  return query('SELECT * FROM seasons ORDER BY year DESC LIMIT 1').rows[0];
}

export function currentSeason() {
  return getSeasonRow().year;
}

// The sole player who outlasted everyone else, as a user id, or null while the
// pool is still undecided. Decided by the week the last opponent went out: once
// every game that week has kicked off and the survivor has won every pick up to
// and including it, nothing later (skipping a week, a loss) can take the title
// away. An earlier pick still pending or lost means it isn't theirs yet.
export function getChampion(year, now = new Date()) {
  // Furthest-surviving first; still alive (NULL) outranks any elimination week.
  const { rows } = query(
    `SELECT user_id, CASE WHEN is_eliminated = 1 THEN eliminated_week END AS out_week
     FROM season_entries WHERE season = $1
     ORDER BY out_week IS NULL DESC, out_week DESC LIMIT 2`,
    [year]
  );
  const [leader, runnerUp] = rows;
  // No contest with one entrant, two still alive, or a tie for last standing.
  if (!runnerUp || runnerUp.out_week === null) return null;
  if (leader.out_week !== null && leader.out_week <= runnerUp.out_week) return null;

  const week = runnerUp.out_week;
  const lastKickoff = query(
    'SELECT commence_time FROM games WHERE season = $1 AND week_number = $2',
    [year, week]
  ).rows.map(g => Date.parse(g.commence_time));
  if (lastKickoff.length === 0 || Math.max(...lastKickoff) > now.getTime()) return null;

  const { rows: picks } = query(
    'SELECT week_number, result FROM picks WHERE user_id = $1 AND season = $2 AND week_number <= $3',
    [leader.user_id, year, week]
  );
  // A week whose only pick was voided (cancelled game) still counts as played.
  const playedWeek = picks.some(p => p.week_number === week) || hasVoidedPick(leader.user_id, year, week);
  const survived = playedWeek && picks.every(p => p.result === 'win');
  return survived ? leader.user_id : null;
}

// Clears any elimination recorded against the champion after they had already won.
export function reinstateChampion(year, now = new Date()) {
  const userId = getChampion(year, now);
  if (userId === null) return;
  const { rows } = query(
    `UPDATE season_entries SET is_eliminated = 0, eliminated_week = NULL
     WHERE user_id = $1 AND season = $2 AND is_eliminated = 1
     RETURNING user_id`,
    [userId, year]
  );
  if (rows.length > 0) console.log(`User ${userId} reinstated as ${year} champion`);
}

// Over as soon as there is a champion or nobody is left alive. Otherwise over
// once every week is loaded and every game is final. A week ESPN failed to
// return has no rows yet, so without the week count a partly loaded schedule
// would look finished. The calendar check covers a cancelled game that
// never reaches "complete", which would otherwise block opening the next season.
export function isSeasonOver(year, now = new Date()) {
  if (now.getFullYear() > year) return true;
  if (getChampion(year, now) !== null) return true;
  const entries = query(
    'SELECT COUNT(*) AS total, SUM(is_eliminated = 0) AS alive FROM season_entries WHERE season = $1',
    [year]
  ).rows[0];
  if (entries.total > 0 && entries.alive === 0) return true;
  const { rows } = query(
    `SELECT COUNT(DISTINCT week_number) AS weeks, SUM(status NOT IN ('complete', 'cancelled')) AS unfinished
     FROM games WHERE season = $1`,
    [year]
  );
  return rows[0].weeks >= REGULAR_SEASON_WEEKS && rows[0].unfinished === 0;
}

// The champion if there is one. Otherwise whoever is still alive wins; several
// survivors share it. If everyone went out, the players who lasted longest do.
function winnerRows(year) {
  const champion = getChampion(year);
  const { rows } = query(
    `SELECT u.id, u.username, u.full_name, e.is_eliminated, e.eliminated_week
     FROM season_entries e JOIN users u ON u.id = e.user_id
     WHERE e.season = $1
     ORDER BY u.username ASC`,
    [year]
  );
  let winners = champion !== null
    ? rows.filter(r => r.id === champion)
    : rows.filter(r => !r.is_eliminated);
  if (winners.length === 0) {
    const lastWeek = Math.max(...rows.map(r => r.eliminated_week));
    winners = rows.filter(r => r.eliminated_week === lastWeek);
  }
  return winners;
}

export function getWinners(year) {
  return winnerRows(year).map(r => r.full_name || r.username);
}

export function getWinnerIds(year) {
  return winnerRows(year).map(r => r.id);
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

function noAccountsYet() {
  return query('SELECT 1 FROM users LIMIT 1').rows.length === 0;
}

export function getSeasonState(now = new Date()) {
  const row = getSeasonRow();
  const over = isSeasonOver(row.year, now);
  // The admin's deadline, capped in case it (or a moved kickoff) lands too late.
  const cutoff = lastEntryTime(row.year);
  let closesAt = row.registration_closes_at;
  if (cutoff && cutoff < new Date(closesAt)) closesAt = cutoff.toISOString();
  // Worked out once here: callers that need the winners' ids (the leaderboard) used to
  // ask again, which repeats the champion calculation.
  const winners = over ? winnerRows(row.year) : [];
  return {
    year: row.year,
    entryFee: row.entry_fee,
    closesAt,
    over,
    winners: winners.map(r => r.full_name || r.username),
    winnerIds: winners.map(r => r.id),
    // With no accounts yet the first sign-up becomes the admin, so a fresh deploy
    // (whose seeded deadline may already have passed) must be able to take it.
    registrationOpen: !over && (now < new Date(closesAt) || noAccountsYet()),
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
