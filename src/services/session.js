import jwt from 'jsonwebtoken';
import { JWT_SECRET } from '../config.js';

// The `v` claim is the account's token_version. Bumping it (a password change or
// reset) makes every token issued before it stop working. Tokens from before this
// existed have no `v` and count as version 0, which is the column's default.
export function signSession(user) {
  return jwt.sign(
    { userId: user.id, username: user.username, isAdmin: user.is_admin === 1, v: user.token_version ?? 0 },
    JWT_SECRET,
    { expiresIn: '7d' }
  );
}
