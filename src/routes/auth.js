import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { query } from '../db/index.js';
import { requireAuth } from '../middleware/auth.js';
import { addEntry, getSeasonState, userPayload } from '../services/season.js';
import { JWT_SECRET } from '../config.js';

const router = Router();

const COOKIE_OPTS = {
  httpOnly: true,
  sameSite: 'lax',
  secure: process.env.NODE_ENV === 'production',
  maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
};

router.get('/registration-status', (req, res) => {
  const season = getSeasonState();
  res.json({ open: season.registrationOpen, closesAt: season.closesAt, season: season.year });
});

router.post('/register', async (req, res) => {
  if (!getSeasonState().registrationOpen) {
    return res.status(403).json({ error: 'Registration is closed — sign-ups have been locked for the season' });
  }

  const { username, password, fullName } = req.body;

  if (!username || !password || !fullName) {
    return res.status(400).json({ error: 'Full name, username, and password required' });
  }

  if (username.length < 2 || username.length > 30) {
    return res.status(400).json({ error: 'Username must be 2-30 characters' });
  }

  const trimmedFullName = fullName.trim();
  if (trimmedFullName.length < 2 || trimmedFullName.length > 60) {
    return res.status(400).json({ error: 'Full name must be 2-60 characters' });
  }

  if (password.length < 4) {
    return res.status(400).json({ error: 'Password must be at least 4 characters' });
  }

  // Check if username is taken
  const { rows: existing } = query('SELECT id FROM users WHERE username = $1', [username]);
  if (existing.length > 0) {
    return res.status(409).json({ error: 'Username already taken' });
  }

  // First user becomes admin
  const { rows: allUsers } = query('SELECT COUNT(*) as count FROM users');
  const isAdmin = allUsers[0].count === 0 ? 1 : 0;

  const passwordHash = await bcrypt.hash(password, 10);

  const result = query(
    'INSERT INTO users (username, password_hash, full_name, is_admin) VALUES ($1, $2, $3, $4)',
    [username, passwordHash, trimmedFullName, isAdmin]
  );

  const userId = result.lastInsertRowid;

  // Signing up also joins the season that's open.
  addEntry(userId, getSeasonState().year);

  const token = jwt.sign(
    { userId: Number(userId), username, isAdmin: isAdmin === 1 },
    JWT_SECRET,
    { expiresIn: '7d' }
  );

  res.cookie('token', token, COOKIE_OPTS);
  const user = query('SELECT * FROM users WHERE id = $1', [userId]).rows[0];
  res.json({ user: userPayload(user) });
});

router.post('/login', async (req, res) => {
  const { username, password } = req.body;

  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password required' });
  }

  const { rows } = query('SELECT * FROM users WHERE username = $1', [username]);
  const user = rows[0];

  if (!user) {
    return res.status(401).json({ error: 'Invalid username or password' });
  }

  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) {
    return res.status(401).json({ error: 'Invalid username or password' });
  }

  const token = jwt.sign(
    { userId: user.id, username: user.username, isAdmin: user.is_admin === 1 },
    JWT_SECRET,
    { expiresIn: '7d' }
  );

  res.cookie('token', token, COOKIE_OPTS);
  res.json({ user: userPayload(user) });
});

// Set a new password. Only usable while the account is flagged must_change_password
// (manually-created accounts logging in with their temp password for the first time).
router.post('/change-password', requireAuth, async (req, res) => {
  const { newPassword } = req.body;

  if (!newPassword || newPassword.length < 4) {
    return res.status(400).json({ error: 'Password must be at least 4 characters' });
  }

  const { rows } = query('SELECT * FROM users WHERE id = $1', [req.user.userId]);
  const user = rows[0];
  if (!user) return res.status(404).json({ error: 'User not found' });

  if (user.must_change_password !== 1) {
    return res.status(403).json({ error: 'Password change is not required for this account' });
  }

  const sameAsOld = await bcrypt.compare(newPassword, user.password_hash);
  if (sameAsOld) {
    return res.status(400).json({ error: 'Pick a password different from the temporary one' });
  }

  const passwordHash = await bcrypt.hash(newPassword, 10);
  query(
    'UPDATE users SET password_hash = $1, must_change_password = 0 WHERE id = $2',
    [passwordHash, user.id]
  );

  res.json({ ok: true });
});

router.post('/logout', (req, res) => {
  res.clearCookie('token');
  res.json({ ok: true });
});

// 401 means "not signed in" (no token, a bad token, or an account that no longer
// exists, in which case the stale cookie is cleared). Anything else that goes
// wrong, such as a database error, is a genuine server error and must not be
// reported as signed out.
router.get('/me', (req, res) => {
  const token = req.cookies?.token;
  if (!token) return res.status(401).json({ error: 'Not authenticated' });

  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch {
    return res.status(401).json({ error: 'Invalid token' });
  }

  const user = query('SELECT * FROM users WHERE id = $1', [payload.userId]).rows[0];
  if (!user) {
    res.clearCookie('token');
    return res.status(401).json({ error: 'User not found' });
  }

  res.json({ user: userPayload(user) });
});

export default router;
