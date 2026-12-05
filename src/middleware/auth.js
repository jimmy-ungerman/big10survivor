import jwt from 'jsonwebtoken';
import { JWT_SECRET } from '../config.js';
import { query } from '../db/index.js';

// Resolves the session cookie to a player, checking it against the account as it
// is now: a deleted account, a demoted admin, or a password change all take effect
// immediately rather than when the token expires. Returns { user } or
// { status, error, clearCookie }.
export function authenticate(req) {
  const token = req.cookies?.token;
  if (!token) return { status: 401, error: 'Not authenticated' };

  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch {
    return { status: 401, error: 'Invalid or expired token' };
  }
  if (!Number.isInteger(payload.userId)) return { status: 401, error: 'Invalid or expired token' };

  const row = query(
    'SELECT id, username, is_admin, token_version FROM users WHERE id = $1',
    [payload.userId]
  ).rows[0];
  if (!row) return { status: 401, error: 'User not found', clearCookie: true };
  if ((payload.v ?? 0) !== row.token_version) {
    // No clearCookie here: a request still carrying the old cookie can be answered
    // after a password change has already installed the new one, and clearing it
    // would sign out the device that was meant to stay signed in.
    return { status: 401, error: 'Your session has ended. Please sign in again.' };
  }
  return { user: { userId: row.id, username: row.username, isAdmin: row.is_admin === 1 } };
}

function guard(requireAdminRole) {
  return (req, res, next) => {
    const result = authenticate(req);
    if (!result.user) {
      if (result.clearCookie) res.clearCookie('token');
      return res.status(result.status).json({ error: result.error });
    }
    if (requireAdminRole && !result.user.isAdmin) {
      return res.status(403).json({ error: 'Admin access required' });
    }
    req.user = result.user;
    next();
  };
}

export const requireAuth = guard(false);
export const requireAdmin = guard(true);

// Placeholder compared against when a username doesn't exist, so a login for an
// unknown name costs the same bcrypt work as a real one and doesn't reveal it.
export const DUMMY_PASSWORD_HASH = '$2b$10$LHb7bXxPYPXj2fP9pEYRG.mM5Ue6N/3JQid7vn4HKW.tatF8sVau.';
