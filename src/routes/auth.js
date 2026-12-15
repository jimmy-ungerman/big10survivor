import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { createHash, timingSafeEqual } from 'node:crypto';
import { query, transaction } from '../db/index.js';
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

// Bcrypt hashes are CPU-bound: this many at once is plenty for a pool this size.
const MAX_CONCURRENT_HASHES = 4;

// Whether `given` is the operator's token. Both sides are hashed first so the
// comparison is constant-length and constant-time.
function tokenMatches(expected, given) {
  if (!expected || typeof given !== 'string') return false;
  const digest = value => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(expected), digest(given));
}

// `now`, `clientIp`, `limits`, `env` and the hashing are injectable so tests can move the
// clock, pretend to be different addresses, and run as a production or dev deployment.
export function createAuthRouter({
  now, clientIp: injectedClientIp, limits: limitOverrides, env = process.env,
  hashPassword = password => bcrypt.hash(password, 10), maxConcurrentHashes = MAX_CONCURRENT_HASHES,
} = {}) {
  const router = Router();
  const limits = { by: process.env.LOGIN_LIMIT_BY || undefined, ...limitOverrides };
  const clientIp = injectedClientIp ?? createClientIp({ by: limits.by });
  const loginAttempts = createAttemptLimiter({ now, limits });
  // Guessing the current password through a hijacked session: a small budget per account.
  // Every sign-up costs a bcrypt hash and a permanent row, so each attempt that gets this
  // far counts and none is refunded. Always per address, whatever LOGIN_LIMIT_BY says: a
  // budget shared by everyone would let one caller lock every other player out of signing up.
  const registerClientIp = injectedClientIp ?? createClientIp({ by: 'address' });
  const registerAttempts = createAttemptLimiter({ now, limits: { ...limits, by: 'address', perUser: Infinity } });
  // The cap that does bound the CPU is on hashes in flight: over it, a request is turned
  // away at once instead of queueing, and nobody is locked out.
  let hashing = 0;

  // Who may create an account right now, decided from the live state. An empty database
  // would hand the first caller the admin account, so there (in production) only the
  // operator's BOOTSTRAP_TOKEN will do. With the token an operator can also create that
  // first admin after the deadline; that account isn't entered in the locked pool.
  function signupRule(setupToken) {
    const empty = userCount() === 0;
    const operator = empty && tokenMatches(env.BOOTSTRAP_TOKEN, setupToken);
    if (empty && env.NODE_ENV === 'production' && !operator) return { allowed: false };
    if (getSeasonState().registrationOpen) return { allowed: true, enroll: true };
    if (operator) return { allowed: true, enroll: false };
    return { allowed: false };
  }
  const closed = res => res.status(403).json({ error: 'Registration is closed — sign-ups have been locked for the season' });
  const passwordAttempts = createAttemptLimiter({ now, limits: { perUser: 5 } });

  router.get('/registration-status', (req, res) => {
    const season = getSeasonState();
    // An empty production database is claimed with the operator's token, not by sign-up.
    const awaitingOperator = env.NODE_ENV === 'production' && userCount() === 0;
    res.json({ open: season.registrationOpen && !awaitingOperator, closesAt: season.closesAt, season: season.year });
  });

  router.post('/register', async (req, res) => {
    const { setupToken } = req.body ?? {};
    // Turn away what can't succeed before spending anything. A request that might carry the
    // operator's token goes on, so wrong guesses are counted by the limiter below.
    if (!signupRule(setupToken).allowed && !(userCount() === 0 && env.BOOTSTRAP_TOKEN)) return closed(res);

    const parsed = parseNewAccount(req.body);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const { username, password, fullName } = parsed;

    // Cheap early exit so an obvious duplicate doesn't cost a bcrypt hash.
    if (findUserByUsername(username)) {
      return res.status(409).json({ error: 'Username already taken' });
    }

    const attempt = registerAttempts.begin(registerClientIp(req), 'register');
    if (attempt.blocked) return tooManyAttempts(res, attempt);
    if (!signupRule(setupToken).allowed) return closed(res);

    if (hashing >= maxConcurrentHashes) {
      res.set('Retry-After', '1');
      return res.status(503).json({ error: 'Sign-ups are busy right now. Try again in a moment.' });
    }
    hashing += 1;
    let passwordHash;
    try {
      passwordHash = await hashPassword(password);
    } finally {
      hashing -= 1;
    }

    // Nothing below awaits, so the rule, the "first user is admin" decision and the insert
    // (which re-checks the name) can't interleave with a sign-up that was hashing too.
    // Signing up also joins the season that's open: the account and its entry are
    // created together, so a failure can't leave an account that isn't in the pool.
    let denied = false;
    const userId = transaction(() => {
      const rule = signupRule(setupToken);
      if (!rule.allowed) { denied = true; return null; }
      const id = createUser({ username, passwordHash, fullName, isAdmin: userCount() === 0 });
      if (id !== null && rule.enroll) addEntry(id, getSeasonState().year);
      return id;
    });
    if (denied) return closed(res);
    if (userId === null) {
      return res.status(409).json({ error: 'Username already taken' });
    }

    const user = query('SELECT * FROM users WHERE id = $1', [userId]).rows[0];
    res.cookie('token', signSession(user), COOKIE_OPTS);
    res.json({ user: userPayload(user) });
  });

  router.post('/login', async (req, res) => {
    const { username, password } = req.body ?? {};

    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
      return res.status(400).json({ error: 'Username and password required' });
    }

    const user = findUserForLogin(username);

    // Count the attempt before the slow password check, so overlapping requests
    // can't all be admitted. A real account is identified by its id (accounts that
    // differ only in case or padding stay separate); a name that doesn't exist, by
    // its normalized spelling, so it limits exactly like one that does.
    const identity = user ? `acct:${user.id}` : `name:${username}`;
    const attempt = loginAttempts.begin(clientIp(req), identity);
    if (attempt.blocked) return tooManyAttempts(res, attempt);

    // Always do the hash comparison, even for a name that doesn't exist, so the
    // response time doesn't reveal which usernames are real.
    const matches = await bcrypt.compare(password, user ? user.password_hash : DUMMY_PASSWORD_HASH);
    if (!user || !matches) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    attempt.succeed();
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
      const attempt = passwordAttempts.begin(null, `acct:${user.id}`);
      if (attempt.blocked) return tooManyAttempts(res, attempt);

      if (!(await bcrypt.compare(currentPassword, user.password_hash))) {
        return res.status(403).json({ error: 'Current password is incorrect' });
      }
      attempt.succeed();
    }

    if (await bcrypt.compare(newPassword, user.password_hash)) {
      return res.status(400).json({ error: 'Pick a password different from your current one' });
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);
    // Only if the account is still as it was when we checked the credentials: an
    // admin reset or another password change that landed while we were hashing
    // revoked them, and must not be overwritten.
    const updated = query(
      `UPDATE users SET password_hash = $1, must_change_password = 0, token_version = token_version + 1
       WHERE id = $2 AND token_version = $3 RETURNING *`,
      [passwordHash, user.id, user.token_version]
    ).rows[0];
    if (!updated) {
      return res.status(409).json({ error: 'Your password was changed while this was happening. Please sign in again.' });
    }

    // The bump ended every session, this one included; issue a fresh one.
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
