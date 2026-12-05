import { query } from './helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { closeDb } from '../src/db/index.js';

test('closeDb truncates the WAL itself, even when another connection keeps the file open', () => {
  const path = process.env.DB_PATH;
  // SQLite checkpoints on the *last* close anyway, so hold a second connection
  // open: only the explicit PRAGMA in closeDb() can empty the WAL now.
  query('CREATE TABLE scratch (x)');
  const other = new DatabaseSync(path);
  other.prepare('SELECT COUNT(*) FROM scratch').get(); // a connection only joins the WAL once it reads
  for (let i = 0; i < 50; i++) query('INSERT INTO scratch (x) VALUES ($1)', [i]);
  assert.ok(statSync(`${path}-wal`).size > 0, 'precondition: there is WAL to checkpoint');

  closeDb();
  assert.equal(statSync(`${path}-wal`).size, 0);
  other.close();
});

test('closeDb leaves the connection closed and is safe to call twice', () => {
  assert.throws(() => query('SELECT 1 AS n'), /not open|closed/i);
  assert.doesNotThrow(() => closeDb());
});
