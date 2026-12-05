import { query } from './helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeDb } from '../src/db/index.js';

test('closeDb checkpoints and closes the database, and is safe to call twice', () => {
  assert.equal(query('SELECT 1 AS n').rows[0].n, 1);
  closeDb();
  assert.throws(() => query('SELECT 1 AS n'), /not open|closed/i);
  assert.doesNotThrow(() => closeDb());
});
