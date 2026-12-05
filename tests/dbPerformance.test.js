import { resetWorld, addUser, addGame, query, YEAR } from './helpers.js';
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { transaction, cacheStats, connectionSettings } from '../src/db/index.js';
import { seedSchedule } from '../src/services/schedule.js';

describe('indexes', () => {
  // A second, read-only connection, so EXPLAIN works whatever query() does with statements.
  let reader;
  before(() => { reader = new DatabaseSync(process.env.DB_PATH, { readOnly: true }); });
  after(() => reader.close());
  const plan = sql => reader.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(r => r.detail).join(' | ');

  // The queries below are the ones the app runs on every request or every poll.
  const cases = [
    ["a week's games", 'SELECT * FROM games WHERE week_number = 5 AND season = 2026 ORDER BY commence_time ASC', 'idx_games_season_week'],
    ['the whole schedule', 'SELECT * FROM games WHERE season = 2026 ORDER BY week_number ASC, commence_time ASC', 'idx_games_season_week'],
    ['the current week', "SELECT MIN(week_number) AS wk FROM games WHERE season = 2026 AND status NOT IN ('complete','postponed','cancelled')", 'idx_games_season_week'],
    ["a week's picks", 'SELECT p.id FROM picks p WHERE p.week_number = 5 AND p.season = 2026', 'idx_picks_season_week'],
    ["a player's picks in a season", 'SELECT p.id FROM picks p WHERE p.user_id = 7 AND p.season = 2026', 'idx_picks_user_season'],
    ['picks on a game', 'SELECT id FROM picks WHERE game_id = 9', 'idx_picks_game'],
    ["a week's planned picks", 'SELECT id FROM planned_picks WHERE season = 2026 AND week_number = 5', 'idx_planned_picks_season_week'],
    ["a season's entries", 'SELECT user_id FROM season_entries WHERE season = 2026', 'idx_season_entries_season'],
    ['a login by name (case-insensitive)', "SELECT * FROM users WHERE username = 'x' COLLATE NOCASE LIMIT 2", 'idx_users_username_nocase'],
  ];
  for (const [name, sql, index] of cases) {
    test(`${name} uses ${index}`, () => assert.match(plan(sql), new RegExp(index), plan(sql)));
  }

  test('adding the indexes to an existing database is harmless to run again', () => {
    assert.doesNotThrow(() => query('CREATE INDEX IF NOT EXISTS idx_games_season_week ON games(season, week_number)'));
  });
});

describe('prepared statement cache', () => {
  beforeEach(resetWorld);

  test('a repeated statement is prepared once', () => {
    const before = cacheStats();
    for (let i = 0; i < 4; i++) query('SELECT COUNT(*) AS n FROM games WHERE season = $1', [YEAR]);
    const after = cacheStats();
    assert.equal(after.misses - before.misses, 1);
    assert.equal(after.hits - before.hits, 3);
  });

  test('each call binds its own parameters, never the previous ones', () => {
    const a = addUser(), b = addUser();
    const sql = 'SELECT id FROM users WHERE id = $1';
    assert.equal(query(sql, [a]).rows[0].id, a);
    assert.equal(query(sql, [b]).rows[0].id, b);
    assert.equal(query(sql, [999999]).rows.length, 0);
    assert.equal(query(sql, [a]).rows[0].id, a);
  });

  test('inserts, RETURNING and lastInsertRowid still work when cached', () => {
    const insert = "INSERT INTO users (username, password_hash) VALUES ($1, 'x')";
    const first = Number(query(insert, ['cache-a']).lastInsertRowid);
    const second = Number(query(insert, ['cache-b']).lastInsertRowid);
    assert.equal(second, first + 1);
    const updated = query('UPDATE users SET full_name = $1 WHERE id = $2 RETURNING id, full_name', ['Cache B', second]);
    assert.deepEqual(updated.rows.map(r => r.full_name), ['Cache B']);
  });

  test('a cached SELECT * sees a column added afterwards (startup migrations do this)', () => {
    query('CREATE TABLE evolving (a INTEGER)');
    query('INSERT INTO evolving (a) VALUES (1)');
    assert.deepEqual(Object.keys(query('SELECT * FROM evolving').rows[0]), ['a']);
    query('ALTER TABLE evolving ADD COLUMN b INTEGER DEFAULT 7');
    assert.deepEqual(Object.keys(query('SELECT * FROM evolving').rows[0]), ['a', 'b']);
  });

  test('the cache is bounded', () => {
    for (let i = 0; i < cacheStats().max + 100; i++) query(`SELECT ${i} AS n`);
    assert.ok(cacheStats().size <= cacheStats().max);
    assert.equal(query('SELECT 1 AS n').rows[0].n, 1); // and still works afterwards
  });
});

describe('transactions', () => {
  beforeEach(() => { query('DROP TABLE IF EXISTS tx_t'); query('CREATE TABLE tx_t (x INTEGER)'); });
  const rows = () => query('SELECT x FROM tx_t ORDER BY x').rows.map(r => r.x);

  test('commits everything when the function finishes', () => {
    const result = transaction(() => { query('INSERT INTO tx_t VALUES (1)'); query('INSERT INTO tx_t VALUES (2)'); return 'done'; });
    assert.equal(result, 'done');
    assert.deepEqual(rows(), [1, 2]);
  });

  test('undoes everything and rethrows when it throws', () => {
    assert.throws(() => transaction(() => { query('INSERT INTO tx_t VALUES (1)'); throw new Error('boom'); }), /boom/);
    assert.deepEqual(rows(), []);
  });

  test('a failure afterwards leaves the connection usable', () => {
    assert.throws(() => transaction(() => { throw new Error('boom'); }));
    transaction(() => query('INSERT INTO tx_t VALUES (5)'));
    assert.deepEqual(rows(), [5]);
  });

  test('nested: an inner transaction that succeeds is kept when the outer one commits', () => {
    const inner = transaction(() => {
      query('INSERT INTO tx_t VALUES (1)');
      return transaction(() => { query('INSERT INTO tx_t VALUES (2)'); return 'inner result'; });
    });
    assert.equal(inner, 'inner result');
    assert.deepEqual(rows(), [1, 2]);
  });

  test('nested: an inner failure the outer one catches only undoes the inner work', () => {
    let caught;
    transaction(() => {
      query('INSERT INTO tx_t VALUES (1)');
      try { transaction(() => { query('INSERT INTO tx_t VALUES (2)'); throw new Error('inner'); }); } catch (err) { caught = err; }
      query('INSERT INTO tx_t VALUES (3)');
    });
    assert.equal(caught?.message, 'inner');   // the inner function's own error, not a failure to start it
    assert.deepEqual(rows(), [1, 3]);         // 2 was undone; 1 and 3 were kept
  });

  test('nested: an outer failure undoes the inner work too', () => {
    assert.throws(() => transaction(() => {
      transaction(() => query('INSERT INTO tx_t VALUES (1)'));
      throw new Error('outer');
    }), /^Error: outer$/);
    assert.deepEqual(rows(), []);
  });

  test('refuses an async function, which would hold the transaction open while other requests run', async () => {
    assert.throws(() => transaction(async () => { query('INSERT INTO tx_t VALUES (1)'); }), /synchronous/);
    await new Promise(r => setImmediate(r));
    assert.deepEqual(rows(), []);                       // what it did was undone
    transaction(() => query('INSERT INTO tx_t VALUES (2)')); // and no transaction is left open
    assert.deepEqual(rows(), [2]);
  });
});

describe('seeding is all or nothing', () => {
  beforeEach(resetWorld);
  const event = (id, over = {}) => ({ espnId: id, homeTeam: 'Michigan Wolverines', awayTeam: 'Purdue Boilermakers', homeAbbr: 'M', awayAbbr: 'P',
    homeRank: null, awayRank: null, commenceTime: new Date(Date.now() + 3600e3).toISOString(), status: 'scheduled', homeScore: null, awayScore: null, ...over });

  test('a game that cannot be stored leaves none of the others behind', async () => {
    const broken = async () => ({ season: YEAR, failedWeeks: [], schedule: { 1: [event('ok-1'), event(null), event('ok-3')] } });
    await assert.rejects(seedSchedule(YEAR, { fetchSchedule: broken }));
    assert.equal(query('SELECT COUNT(*) AS n FROM games').rows[0].n, 0);
  });
});

describe('connection settings', () => {
  test('waits for a busy database instead of failing at once', () => {
    assert.ok(connectionSettings().busyTimeoutMs >= 1000);
    assert.equal(connectionSettings().journalMode, 'wal');
    assert.equal(connectionSettings().foreignKeys, 1);
  });
});
