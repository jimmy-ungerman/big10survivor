// Runs against an existing database from before sessions were versioned, so it
// sets up its own file instead of using helpers.js (which starts from a fresh one).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

const dir = mkdtempSync(join(tmpdir(), 'b10-migration-'));
process.env.DB_PATH = join(dir, 'old.db');
after(() => rmSync(dir, { recursive: true, force: true }));

// An old database: a users table without token_version, with a player in it.
const old = new DatabaseSync(process.env.DB_PATH);
old.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
  full_name TEXT, is_admin INTEGER DEFAULT 0, is_eliminated INTEGER DEFAULT 0, eliminated_week INTEGER, is_paid INTEGER DEFAULT 0,
  must_change_password INTEGER DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
old.exec("INSERT INTO users (username, password_hash) VALUES ('veteran', 'x')");
old.close();

const { initDb, query, ensureTokenVersionColumn } = await import('../src/db/index.js');

test('startup adds token_version to an existing database, defaulting existing players to 0', () => {
  initDb();
  const row = query("SELECT token_version FROM users WHERE username = 'veteran'").rows[0];
  assert.equal(row.token_version, 0);
});

test('running it again is harmless', () => {
  assert.doesNotThrow(() => initDb());
});

test('a real failure to add the column stops startup instead of being swallowed', () => {
  const failing = {
    prepare: () => ({ all: () => [{ name: 'id' }] }),
    exec: () => { throw new Error('database is locked'); },
  };
  assert.throws(() => ensureTokenVersionColumn(failing), /database is locked/);
});

test('an existing column is left alone', () => {
  const present = {
    prepare: () => ({ all: () => [{ name: 'id' }, { name: 'token_version' }] }),
    exec: () => { throw new Error('should not run'); },
  };
  assert.doesNotThrow(() => ensureTokenVersionColumn(present));
});

test('addColumnIfMissing ignores a column that exists but not any other failure', async () => {
  const { initDb, addColumnIfMissing, query } = await import('../src/db/index.js');
  initDb();
  addColumnIfMissing('ALTER TABLE users ADD COLUMN is_paid INTEGER DEFAULT 0'); // already there
  assert.throws(() => addColumnIfMissing('ALTER TABLE no_such_table ADD COLUMN x INTEGER'), /no such table/);
  assert.throws(() => addColumnIfMissing('ALTER TABLE users ADD COLUMN y INTEGER NOT NULL'), /NOT NULL/);
  assert.ok(query('SELECT 1 AS ok').rows.length);
});
