import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { MIN_PASSWORD_LENGTH } from '../../shared/passwordPolicy.js';
import { requireAdmin } from '../middleware/auth.js';
import { query, transaction } from '../db/index.js';
import { currentSeason, getCurrentWeek, seedSchedule, IncompleteScheduleError } from '../services/schedule.js';
import { addEntry, getEntry, getSeasonState, lastEntryTime } from '../services/season.js';
import { parseNewAccount, isValidPassword, findUserByUsername, createUser } from '../services/accounts.js';

// `seed` is injectable so tests don't call ESPN.
export function createAdminRouter({ seed = seedSchedule } = {}) {
const router = Router();

// Which active (non-eliminated) players haven't submitted a pick for a given
// week yet. Defaults to the current week/season (see services/schedule.js).
// Also surfaces queued Plan-tab picks so the admin can see who's covered by
// auto-submit (see jobs/autoPicker.js) vs. truly missing.
router.get('/missing-picks', requireAdmin, (req, res) => {
  const season = req.query.season ? Number(req.query.season) : currentSeason();
  const week = req.query.week ? Number(req.query.week) : getCurrentWeek(season);

  const { rows: users } = query(
    `SELECT u.id, u.username, u.full_name FROM users u
     JOIN season_entries e ON e.user_id = u.id AND e.season = $1
     WHERE e.is_eliminated = 0 ORDER BY u.username ASC`,
    [season]
  );

  const { rows: picks } = query(
    'SELECT DISTINCT user_id FROM picks WHERE week_number = $1 AND season = $2',
    [week, season]
  );
  const pickedUserIds = new Set(picks.map(p => p.user_id));

  const { rows: planned } = query(
    'SELECT user_id, team_name FROM planned_picks WHERE week_number = $1 AND season = $2',
    [week, season]
  );
  const plannedByUser = new Map();
  for (const p of planned) {
    if (!plannedByUser.has(p.user_id)) plannedByUser.set(p.user_id, []);
    plannedByUser.get(p.user_id).push(p.team_name);
  }

  const { rows: kickoffRows } = query(
    'SELECT MIN(commence_time) AS next_kickoff FROM games WHERE season = $1 AND week_number = $2',
    [season, week]
  );

  const missing = users
    .filter(u => !pickedUserIds.has(u.id))
    .map(u => ({
      id: u.id,
      username: u.username,
      fullName: u.full_name,
      plannedTeams: plannedByUser.get(u.id) || [],
    }));

  res.json({
    week,
    season,
    missing,
    totalActive: users.length,
    nextKickoff: kickoffRows[0]?.next_kickoff ?? null,
  });
});

// Open next year's pool. Pulls that schedule from ESPN first, so a season can't
// be opened before there are games to pick.
router.post('/seasons', requireAdmin, async (req, res) => {
  const current = getSeasonState();
  if (!current.over) {
    return res.status(400).json({ error: `The ${current.year} season isn't over yet` });
  }

  const { entryFee, closesAt } = req.body;
  if (typeof entryFee !== 'number' || !Number.isFinite(entryFee) || entryFee < 0) {
    return res.status(400).json({ error: 'Entry fee must be a number, 0 or more' });
  }

  const year = current.year + 1;
  try {
    // Strict: a schedule with weeks missing would open a season with holes in it.
    await seed(year, { strict: true });
  } catch (err) {
    console.error('Open season schedule seed failed:', err);
    // Say which weeks failed when that's what happened; never echo other errors (e.g. SQLite's).
    const detail = err instanceof IncompleteScheduleError ? `: ${err.message}` : '';
    return res.status(502).json({ error: `Could not load the ${year} schedule${detail}` });
  }

  const firstKickoff = query(
    'SELECT MIN(commence_time) AS t FROM games WHERE season = $1',
    [year]
  ).rows[0].t;
  if (!firstKickoff) {
    return res.status(400).json({ error: `ESPN has no ${year} games yet — try again later` });
  }

  // Sign-ups close at the first kickoff unless the admin picked another time.
  const deadline = new Date(closesAt || firstKickoff);
  if (Number.isNaN(deadline.getTime()) || deadline <= new Date()) {
    return res.status(400).json({ error: 'Sign-up deadline must be a time in the future' });
  }
  const cutoff = lastEntryTime(year);
  if (cutoff && deadline > cutoff) {
    return res.status(400).json({ error: "Sign-ups can't close after the last week 1 kickoff" });
  }

  query(
    `INSERT INTO seasons (year, entry_fee, registration_closes_at) VALUES ($1, $2, $3)
     ON CONFLICT(year) DO NOTHING`,
    [year, entryFee, deadline.toISOString()]
  );
  res.json({ season: getSeasonState() });
});

// Accounts that aren't playing this season — so the admin can still add them
// after the deadline, or reset their password.
router.get('/not-joined', requireAdmin, (req, res) => {
  const { rows } = query(
    `SELECT id, username, full_name FROM users
     WHERE id NOT IN (SELECT user_id FROM season_entries WHERE season = $1)
     ORDER BY username ASC`,
    [currentSeason()]
  );
  res.json({
    users: rows.map(u => ({ id: u.id, username: u.username, fullName: u.full_name })),
  });
});

router.post('/users/:id/join', requireAdmin, (req, res) => {
  const season = getSeasonState();
  if (season.over) {
    return res.status(400).json({ error: `The ${season.year} season is over` });
  }

  const { rows } = query('SELECT id FROM users WHERE id = $1', [req.params.id]);
  if (rows.length === 0) {
    return res.status(404).json({ error: 'User not found' });
  }

  addEntry(rows[0].id, season.year);
  res.json({ ok: true });
});

// Manually create an account (for people who registered out-of-band after the
// registration lock). They log in with the temp password and are forced to
// change it on first login (must_change_password = 1).
router.post('/users', requireAdmin, async (req, res) => {
  const parsed = parseNewAccount(
    { ...req.body, password: req.body?.tempPassword },
    { passwordLabel: 'Temporary password' }
  );
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const { username, password, fullName } = parsed;
  const { isPaid } = req.body;

  if (findUserByUsername(username)) {
    return res.status(409).json({ error: 'Username already taken' });
  }

  const passwordHash = await bcrypt.hash(password, 10);

  // No awaits from here on, so a simultaneous create of the same name can't slip in.
  // The account and its season entry are created together. Off-season there's
  // nothing to join: they opt in when the next one opens.
  const userId = transaction(() => {
    const id = createUser({ username, passwordHash, fullName, mustChangePassword: true });
    const season = getSeasonState();
    if (id !== null && !season.over) addEntry(id, season.year, { isPaid });
    return id;
  });
  if (userId === null) {
    return res.status(409).json({ error: 'Username already taken' });
  }

  res.json({
    user: {
      id: userId,
      username,
      fullName,
      isPaid: !!isPaid,
      mustChangePassword: true,
    },
  });
});

// Reset a user's password (the "forgot password" flow — no email). Admin hands
// the user the temp password out-of-band; they're forced to change it on next login.
router.post('/users/:id/reset-password', requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { tempPassword } = req.body ?? {};

  if (!isValidPassword(tempPassword)) {
    return res.status(400).json({ error: `Temporary password must be at least ${MIN_PASSWORD_LENGTH} characters` });
  }

  const { rows } = query('SELECT id, username FROM users WHERE id = $1', [id]);
  if (rows.length === 0) {
    return res.status(404).json({ error: 'User not found' });
  }

  const passwordHash = await bcrypt.hash(tempPassword, 10);
  query(
    // Bumping token_version also ends any session the old password was used for.
    'UPDATE users SET password_hash = $1, must_change_password = 1, token_version = token_version + 1 WHERE id = $2',
    [passwordHash, id]
  );

  res.json({ ok: true, id: Number(id), username: rows[0].username, mustChangePassword: true });
});

router.patch('/users/:id/paid', requireAdmin, (req, res) => {
  const { id } = req.params;
  const { paid } = req.body;

  if (typeof paid !== 'boolean') {
    return res.status(400).json({ error: 'paid must be a boolean' });
  }

  const season = currentSeason();
  if (!getEntry(Number(id), season)) {
    return res.status(404).json({ error: `Player isn't in the ${season} pool` });
  }

  query(
    'UPDATE season_entries SET is_paid = $1 WHERE user_id = $2 AND season = $3',
    [paid ? 1 : 0, id, season]
  );
  res.json({ ok: true, id: Number(id), isPaid: paid });
});

router.patch('/users/:id/full-name', requireAdmin, (req, res) => {
  const { id } = req.params;
  const { fullName } = req.body;

  const trimmed = typeof fullName === 'string' ? fullName.trim() : '';
  if (trimmed.length < 2 || trimmed.length > 60) {
    return res.status(400).json({ error: 'Full name must be 2-60 characters' });
  }

  const { rows } = query('SELECT id FROM users WHERE id = $1', [id]);
  if (rows.length === 0) {
    return res.status(404).json({ error: 'User not found' });
  }

  query('UPDATE users SET full_name = $1 WHERE id = $2', [trimmed, id]);
  res.json({ ok: true, id: Number(id), fullName: trimmed });
});

return router;
}

export default createAdminRouter();
