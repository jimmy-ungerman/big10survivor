import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdirSync, existsSync } from 'node:fs';
import { ENTRY_FEE, REGISTRATION_CLOSES_AT } from '../config.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const DB_PATH = process.env.DB_PATH || './data/big10survivor.db';

// Ensure the data directory exists
const dbDir = DB_PATH.substring(0, DB_PATH.lastIndexOf('/'));
if (dbDir) {
  mkdirSync(dbDir, { recursive: true });
}

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');
// Wait for a lock instead of failing at once with "database is locked" (a backup,
// a shell session, or the app's own overlapping work).
db.exec('PRAGMA busy_timeout = 5000');

// Prepared statements, kept by their SQL text. Preparing is the costly part of
// running a query, and the app runs the same few hundred statements over and over.
// A statement survives a schema change (SQLite re-prepares it itself), and the cache
// is bounded in case a caller ever builds SQL dynamically.
const MAX_STATEMENTS = 200;
const statements = new Map();
let cacheHits = 0;
let cacheMisses = 0;

function statementFor(sql) {
  const cached = statements.get(sql);
  if (cached) { cacheHits += 1; return cached; }
  cacheMisses += 1;
  const normalized = sql.replace(/\$(\d+)/g, '@p$1');
  const entry = {
    stmt: db.prepare(normalized),
    isRead: /^\s*SELECT\b/i.test(normalized) || /\bRETURNING\b/i.test(normalized),
  };
  if (statements.size >= MAX_STATEMENTS) statements.delete(statements.keys().next().value); // oldest
  statements.set(sql, entry);
  return entry;
}

export function query(sql, params = []) {
  const { stmt, isRead } = statementFor(sql);
  const namedParams = {};
  params.forEach((val, i) => { namedParams[`p${i + 1}`] = val; });
  if (isRead) return { rows: stmt.all(namedParams) };
  const result = stmt.run(namedParams);
  return { rows: [], lastInsertRowid: result?.lastInsertRowid };
}

export const cacheStats = () => ({ size: statements.size, max: MAX_STATEMENTS, hits: cacheHits, misses: cacheMisses });

// What this connection is actually using (for tests and diagnostics).
export function connectionSettings() {
  const one = pragma => Object.values(db.prepare(`PRAGMA ${pragma}`).get())[0];
  return { busyTimeoutMs: one('busy_timeout'), journalMode: one('journal_mode'), foreignKeys: one('foreign_keys') };
}

// Runs `fn` as one unit: everything it writes is committed together, or none of it
// if it throws (the error is rethrown). Calls nest, an inner failure being undone on
// its own if the outer function catches it.
//
// `fn` must be synchronous. This is a single connection shared by every request, so a
// transaction left open across an `await` would sweep in whatever other requests
// write in the meantime.
let transactionDepth = 0;
export function transaction(fn) {
  const outermost = transactionDepth === 0;
  const savepoint = `sp${transactionDepth}`;
  db.exec(outermost ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`);
  transactionDepth += 1;
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      result.then(() => {}, () => {}); // it will run unprotected; don't also report it as unhandled
      throw new Error('transaction() needs a synchronous function: awaiting inside it would leave the transaction open while other requests run');
    }
    db.exec(outermost ? 'COMMIT' : `RELEASE ${savepoint}`);
    return result;
  } catch (err) {
    db.exec(outermost ? 'ROLLBACK' : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
    throw err;
  } finally {
    transactionDepth -= 1;
  }
}

// Backstop for case-insensitive unique usernames. The one failure we tolerate is
// an old database that already holds two names differing only by case (it still
// has to start; sign-up falls back to the application-level check). Anything
// else, such as a locked database, is a real fault and is rethrown.
export function ensureUsernameIndex(database = db) {
  try {
    database.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_nocase ON users(username COLLATE NOCASE)');
    return true;
  } catch (err) {
    if (!/UNIQUE constraint failed/.test(err.message)) throw err;
    console.warn('Existing usernames collide when case is ignored; not enforcing a unique index:', err.message);
    return false;
  }
}

// Every authenticated request reads this column, so unlike the older best-effort
// migrations a failure here (a write lock, a full disk) must stop startup.
export function ensureTokenVersionColumn(database = db) {
  const columns = database.prepare('PRAGMA table_info(users)').all();
  if (!columns.some(column => column.name === 'token_version')) {
    database.exec('ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0');
  }
}

// Added after voided_picks shipped. Like token_version, a failure must stop startup:
// the double-pick cap reads this column.
export function ensureVoidedWasDoubleColumn(database = db) {
  const columns = database.prepare('PRAGMA table_info(voided_picks)').all();
  if (!columns.some(column => column.name === 'was_double')) {
    database.exec('ALTER TABLE voided_picks ADD COLUMN was_double INTEGER NOT NULL DEFAULT 0');
  }
}

// Runs one `ALTER TABLE ... ADD COLUMN`. A column that is already there is the
// normal case on every boot after the first; any other failure (a locked
// database, a typo) must stop startup instead of silently skipping the column.
export function addColumnIfMissing(sql) {
  try {
    db.exec(sql);
  } catch (err) {
    if (!/duplicate column name/i.test(err.message)) throw err;
  }
}

export function initDb() {
  const schema = readFileSync(join(__dirname, 'schema.sql'), 'utf8');
  db.exec(schema);

  // Migrations for columns added after initial release
  addColumnIfMissing('ALTER TABLE users ADD COLUMN is_paid INTEGER DEFAULT 0');
  addColumnIfMissing('ALTER TABLE users ADD COLUMN full_name TEXT');
  addColumnIfMissing('ALTER TABLE users ADD COLUMN must_change_password INTEGER DEFAULT 0');
  ensureTokenVersionColumn();
  addColumnIfMissing('ALTER TABLE games ADD COLUMN home_rank INTEGER');
  addColumnIfMissing('ALTER TABLE games ADD COLUMN away_rank INTEGER');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS split_votes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      season INTEGER NOT NULL,
      week_number INTEGER NOT NULL,
      vote INTEGER NOT NULL DEFAULT 0,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, season, week_number)
    )`);
  } catch {}

  // Older split_votes tables predate week_number and are keyed UNIQUE(user_id,
  // season) only — rebuild them so votes scope to a week and reset when it
  // advances. Prior votes are transient UI state, not worth preserving.
  // Read through db.prepare: query() only returns rows for SELECT/RETURNING.
  const splitVotesCols = db.prepare('PRAGMA table_info(split_votes)').all();
  if (!splitVotesCols.some(c => c.name === 'week_number')) {
    db.exec(`
      DROP TABLE split_votes;
      CREATE TABLE split_votes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        season INTEGER NOT NULL,
        week_number INTEGER NOT NULL,
        vote INTEGER NOT NULL DEFAULT 0,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(user_id, season, week_number)
      );
    `);
  }

  ensureUsernameIndex();
  ensureVoidedWasDoubleColumn();

  migrateToSeasons();

  console.log('Database initialized');
}

// Runs once, while `seasons` is still empty: records the season already in this
// database and enters every existing account in it with its current status.
function migrateToSeasons() {
  if (query('SELECT year FROM seasons LIMIT 1').rows.length > 0) return;

  const hasUsers = query('SELECT id FROM users LIMIT 1').rows.length > 0;
  const backupPath = `${DB_PATH}.pre-seasons.bak`;
  if (hasUsers && !existsSync(backupPath)) {
    db.exec(`VACUUM INTO '${backupPath.replaceAll("'", "''")}'`);
    console.log(`Backed up database to ${backupPath}`);
  }

  // Picks identify the season actually played; games may already include a
  // later year's schedule.
  const year =
    query('SELECT MAX(season) AS y FROM picks').rows[0].y ??
    query('SELECT MAX(season) AS y FROM games').rows[0].y ??
    new Date().getFullYear();

  transaction(() => {
    query(
      'INSERT INTO seasons (year, entry_fee, registration_closes_at) VALUES ($1, $2, $3)',
      [year, ENTRY_FEE, REGISTRATION_CLOSES_AT.toISOString()]
    );
    query(
      `INSERT INTO season_entries (user_id, season, is_paid, is_eliminated, eliminated_week, joined_at)
       SELECT id, $1, COALESCE(is_paid, 0), COALESCE(is_eliminated, 0), eliminated_week, created_at
       FROM users`,
      [year]
    );
  });
}

// Checkpoints the WAL into the main file and closes the connection. Called on
// shutdown; safe to call more than once.
let closed = false;
export function closeDb() {
  if (closed) return;
  closed = true;
  statements.clear();
  try { db.exec('PRAGMA optimize'); } catch {}          // refresh the query planner's statistics
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
  db.close();
}

export default { query };
