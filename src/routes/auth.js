import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { query } from '../db/index.js';
import { requireAuth, authenticate, DUMMY_PASSWORD_HASH } from '../middleware/auth.js';
import { createAttemptLimiter, createClientIp } from '../middleware/rateLimit.js';
import { MIN_PASSWORD_LENGTH } from '../../shared/passwordPolicy.js';
import { signSession } from '../services/session.js';
import { addEntry, getSeasonState, userPayload } from '../services/season.js';
import { parseNewAccount, isValidPassword, findUserByUsername, findUserForLogin, createUser, userCount } from '../services/accounts.js';

const COOKIE_OPTS = {
  httpOnly: true,
  sameSite: 'lax',
  secure: process.env.NODE_ENV === 'production',
  maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
};

function tooManyAttempts(res, { retryAfterSeconds }) {
  res.set('Retry-After', String(retryAfterSeconds));
  const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  return res.status(429).json({
    error: `Too many failed attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
    retryAfterSeconds,
  });
}

// `now`, `clientIp` and `limits` are injectable so tests can move the clock and
// pretend to be different addresses.
export function createAuthRouter({ now, clientIp = createClientIp(), limits } = {}) {
  const router = Router();
  const loginAttempts = createAttemptLimiter({ now, limits });
  // Guessing the current password through a hijacked session: a small budget per account.
  const passwordAttempts = createAttemptLimiter({ now, limits: { perUser: 5 } });

  router.get('/registration-status', (req, res) => {
    const season = getSeasonState();
    res.json({ open: season.registrationOpen, closesAt: season.closesAt, season: season.year });
  });

  router.post('/register', async (req, res) => {
    if (!getSeasonState().registrationOpen) {
      return res.status(403).json({ error: 'Registration is closed — sign-ups have been locked for the season' });
    }

    const parsed = parseNewAccount(req.body);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const { username, password, fullName } = parsed;

    // Cheap early exit so an obvious duplicate doesn't cost a bcrypt hash.
    if (findUserByUsername(username)) {
      return res.status(409).json({ error: 'Username already taken' });
    }

    const passwordHash = await bcrypt.hash(password, 10);

    // Nothing below awaits, so the "first user is admin" decision and the insert
    // (which re-checks the name) can't interleave with a sign-up that was hashing too.
    if (!getSeasonState().registrationOpen) {
      return res.status(403).json({ error: 'Registration is closed — sign-ups have been locked for the season' });
    }
    const isAdmin = userCount() === 0;
    const userId = createUser({ username, passwordHash, fullName, isAdmin });
    if (userId === null) {
      return res.status(409).json({ error: 'Username already taken' });
    }

    // Signing up also joins the season that's open.
    addEntry(userId, getSeasonState().year);

    const user = query('SELECT * FROM users WHERE id = $1', [userId]).rows[0];
    res.cookie('token', signSession(user), COOKIE_OPTS);
    res.json({ user: userPayload(user) });
  });

  router.post('/login', async (req, res) => {
    const { username, password } = req.body ?? {};

    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
      return res.status(400).json({ error: 'Username and password required' });
    }

    const ip = clientIp(req);
    const lock = loginAttempts.check(ip, username);
    if (lock.blocked) return tooManyAttempts(res, lock);

    const user = findUserForLogin(username);

    // Always do the hash comparison, even for a name that doesn't exist, so the
    // response time doesn't reveal which usernames are real.
    const matches = await bcrypt.compare(password, user ? user.password_hash : DUMMY_PASSWORD_HASH);
    if (!user || !matches) {
      loginAttempts.fail(ip, username);
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    loginAttempts.succeed(ip, username);
    res.cookie('token', signSession(user), COOKIE_OPTS);
    res.json({ user: userPayload(user) });
  });

  // Set a new password. A player who signed in with a temporary password (set or
  // reset by an admin) can choose one without it; everyone else must prove they
  // know the current password, so a borrowed or hijacked session can't take over
  // the account. Either way every other session for the account ends.
  router.post('/change-password', requireAuth, async (req, res) => {
    const { currentPassword, newPassword } = req.body ?? {};

    if (!isValidPassword(newPassword)) {
      return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters` });
    }

    const user = query('SELECT * FROM users WHERE id = $1', [req.user.userId]).rows[0];
    if (!user) return res.status(404).json({ error: 'User not found' });

    if (user.must_change_password !== 1) {
      if (typeof currentPassword !== 'string' || !currentPassword) {
        return res.status(400).json({ error: 'Enter your current password' });
      }
      const account = `account:${user.id}`;
      const lock = passwordAttempts.check(null, account);
      if (lock.blocked) return tooManyAttempts(res, lock);

      if (!(await bcrypt.compare(currentPassword, user.password_hash))) {
        passwordAttempts.fail(null, account);
        return res.status(403).json({ error: 'Current password is incorrect' });
      }
      passwordAttempts.succeed(null, account);
    }

    if (await bcrypt.compare(newPassword, user.password_hash)) {
      return res.status(400).json({ error: 'Pick a password different from your current one' });
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);
    query(
      'UPDATE users SET password_hash = $1, must_change_password = 0, token_version = token_version + 1 WHERE id = $2',
      [passwordHash, user.id]
    );

    // The bump above ended every session, this one included; issue a fresh one.
    const updated = query('SELECT * FROM users WHERE id = $1', [user.id]).rows[0];
    res.cookie('token', signSession(updated), COOKIE_OPTS);
    res.json({ ok: true });
  });

  router.post('/logout', (req, res) => {
    res.clearCookie('token');
    res.json({ ok: true });
  });

  // 401 means "not signed in" (no token, a bad token, or an account that no longer
  // exists or whose session was ended, in which case the stale cookie is cleared).
  // Anything else that goes wrong, such as a database error, is a genuine server
  // error and must not be reported as signed out.
  router.get('/me', (req, res) => {
    const result = authenticate(req);
    if (!result.user) {
      if (result.clearCookie) res.clearCookie('token');
      return res.status(result.status).json({ error: result.error });
    }
    const user = query('SELECT * FROM users WHERE id = $1', [result.user.userId]).rows[0];
    res.json({ user: userPayload(user) });
  });

  return router;
}

export default createAuthRouter();
