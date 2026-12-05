import { query } from '../db/index.js';
import { MIN_PASSWORD_LENGTH as MIN_PASSWORD } from '../../shared/passwordPolicy.js';


// Validates and normalises the fields for a new account. Every field must be a
// string (a number or object in the JSON body used to crash with a 500), and
// the username and full name are trimmed so "  jimmy " and "jimmy" are one name.
export function parseNewAccount(body, { passwordLabel = 'Password' } = {}) {
  const { username, password, fullName } = body ?? {};
  const fail = (error) => ({ error });

  if ([username, password, fullName].some(v => typeof v !== 'string' || v.trim() === '')) {
    return fail(`Full name, username, and ${passwordLabel.toLowerCase()} required`);
  }
  const name = username.trim();
  if (name.length < 2 || name.length > 30) return fail('Username must be 2-30 characters');
  const full = fullName.trim();
  if (full.length < 2 || full.length > 60) return fail('Full name must be 2-60 characters');
  if (password.length < MIN_PASSWORD) return fail(`${passwordLabel} must be at least ${MIN_PASSWORD} characters`);

  return { username: name, fullName: full, password };
}

export function isValidPassword(value) {
  return typeof value === 'string' && value.length >= MIN_PASSWORD;
}

// Usernames are unique regardless of case ("Jimmy" and "jimmy" are one person).
export function findUserByUsername(username) {
  return query('SELECT * FROM users WHERE username = $1 COLLATE NOCASE', [username]).rows[0];
}

// Login lookup. An exact match on what was typed wins, so a legacy account
// stored with odd spacing or a case-colliding twin can still sign in with its
// own spelling. Failing that, fall back to a case-insensitive match on the
// trimmed name, but only when it identifies exactly one account.
export function findUserForLogin(typed) {
  const exact = query('SELECT * FROM users WHERE username = $1 COLLATE BINARY', [typed]).rows[0];
  if (exact) return exact;
  const rows = query('SELECT * FROM users WHERE username = $1 COLLATE NOCASE LIMIT 2', [typed.trim()]).rows;
  return rows.length === 1 ? rows[0] : undefined;
}

// Inserts a user and returns its id, or null if the username was taken. The
// name is checked here, synchronously with the insert, so every caller is
// covered even where the unique index could not be created.
export function createUser({ username, passwordHash, fullName, isAdmin = false, mustChangePassword = false }) {
  if (findUserByUsername(username)) return null;
  try {
    const result = query(
      `INSERT INTO users (username, password_hash, full_name, is_admin, must_change_password)
       VALUES ($1, $2, $3, $4, $5)`,
      [username, passwordHash, fullName, isAdmin ? 1 : 0, mustChangePassword ? 1 : 0]
    );
    return Number(result.lastInsertRowid);
  } catch (err) {
    if (/UNIQUE constraint failed: users\.username/.test(err.message)) return null;
    throw err;
  }
}

export function userCount() {
  return query('SELECT COUNT(*) AS count FROM users').rows[0].count;
}
