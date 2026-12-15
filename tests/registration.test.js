import { resetWorld, addUser, addGame, startApp, query, YEAR, HOUR } from './helpers.js';
import bcrypt from 'bcryptjs';
import { ensureUsernameIndex } from '../src/db/index.js';
import { DatabaseSync } from 'node:sqlite';
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createAuthRouter } from '../src/routes/auth.js';
import { applyEliminations } from '../src/jobs/scoreUpdater.js';
import { getSeasonState } from '../src/services/season.js';
import adminRouter from '../src/routes/admin.js';

// These suites register dozens of players from one address; the limiter has its own tests.
const authRouter = createAuthRouter({ limits: { perPair: 1e6, perIp: 1e6, perUser: 1e6 } });

const body = (o = {}) => ({ username: 'jimmy', password: 'hunter22', fullName: 'Jimmy U', ...o });
const userCount = () => query('SELECT COUNT(*) AS n FROM users').rows[0].n;
const adminCount = () => query('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1').rows[0].n;

describe('registration', () => {
  let app;
  before(async () => { app = await startApp({ '/auth': authRouter, '/admin': adminRouter }); });
  after(() => app.close());
  beforeEach(resetWorld);

  describe('input validation', () => {
    test('registers a valid player and joins the season', async () => {
      const res = await app.anon.post('/auth/register', body());
      assert.equal(res.status, 200);
      assert.equal(res.body.user.username, 'jimmy');
      assert.equal(res.body.user.joined, true);
    });

    test('non-string fields are a 400, never a 500', async () => {
      for (const bad of [{ username: 12345 }, { username: { a: 1 } }, { username: ['x', 'y'] },
                         { password: 12345678 }, { password: { a: 1 } }, { fullName: 42 }, { fullName: ['A', 'B'] },
                         { username: null }, { fullName: true }]) {
        const res = await app.anon.post('/auth/register', body(bad));
        assert.equal(res.status, 400, JSON.stringify(bad));
      }
      assert.equal(userCount(), 0);
    });

    test('a missing body is a 400', async () => {
      assert.equal((await app.anon.post('/auth/register', {})).status, 400);
    });

    test('usernames are trimmed before they are checked and stored', async () => {
      const res = await app.anon.post('/auth/register', body({ username: '  jimmy  ' }));
      assert.equal(res.status, 200);
      assert.equal(res.body.user.username, 'jimmy');
      assert.equal((await app.anon.post('/auth/register', body({ username: ' a ' }))).status, 400); // 1 char once trimmed
    });

    test('enforces length limits', async () => {
      assert.equal((await app.anon.post('/auth/register', body({ username: 'x'.repeat(31) }))).status, 400);
      assert.equal((await app.anon.post('/auth/register', body({ password: 'abc' }))).status, 400);
      assert.equal((await app.anon.post('/auth/register', body({ fullName: ' ' }))).status, 400);
    });
  });

  describe('usernames are unique regardless of case', () => {
    test('a different-case duplicate is a 409', async () => {
      await app.anon.post('/auth/register', body({ username: 'jimmy' }));
      for (const name of ['Jimmy', 'JIMMY', ' jimmy ']) {
        const res = await app.anon.post('/auth/register', body({ username: name }));
        assert.equal(res.status, 409, name);
      }
      assert.equal(userCount(), 1);
    });

    test('login matches regardless of case, so a phone capitalising the first letter still works', async () => {
      await app.anon.post('/auth/register', body({ username: 'jimmy', password: 'hunter22' }));
      const res = await app.anon.post('/auth/login', { username: 'Jimmy', password: 'hunter22' });
      assert.equal(res.status, 200);
      assert.equal(res.body.user.username, 'jimmy');
    });

    test('login rejects non-string credentials with a 400', async () => {
      assert.equal((await app.anon.post('/auth/login', { username: { a: 1 }, password: 'x' })).status, 400);
      assert.equal((await app.anon.post('/auth/login', { username: 'jimmy', password: 12345 })).status, 400);
    });
  });

  describe('simultaneous sign-ups', () => {
    test('only one of two first-ever registrations becomes admin', async () => {
      const results = await Promise.all([
        app.anon.post('/auth/register', body({ username: 'alice' })),
        app.anon.post('/auth/register', body({ username: 'bob' })),
      ]);
      assert.deepEqual(results.map(r => r.status), [200, 200]);
      assert.equal(adminCount(), 1);
    });

    test('two sign-ups for the same username give one 200 and one 409, never a 500', async () => {
      const results = await Promise.all([
        app.anon.post('/auth/register', body({ username: 'dup' })),
        app.anon.post('/auth/register', body({ username: 'dup' })),
        app.anon.post('/auth/register', body({ username: 'DUP' })),
      ]);
      assert.deepEqual(results.map(r => r.status).sort(), [200, 409, 409]);
      assert.equal(userCount(), 1);
    });
  });

  describe('admin-created accounts', () => {
    let admin;
    beforeEach(() => { admin = addUser({ admin: true }); });
    const create = (over = {}) => app.as(admin, { admin: true }).post('/admin/users',
      { username: 'newbie', fullName: 'New Bie', tempPassword: 'temp1234', ...over });

    test('creates an account that must change its password', async () => {
      const res = await create();
      assert.equal(res.status, 200);
      assert.equal(res.body.user.mustChangePassword, true);
    });
    test('applies the same validation as sign-up', async () => {
      for (const bad of [{ username: 123 }, { tempPassword: 99999999 }, { fullName: { x: 1 } }, { username: ' a ' }]) {
        assert.equal((await create(bad)).status, 400, JSON.stringify(bad));
      }
    });
    test('rejects a duplicate username in any case', async () => {
      await create({ username: 'newbie' });
      assert.equal((await create({ username: 'NewBie' })).status, 409);
    });
    test('two simultaneous creates of the same name give one 200 and one 409', async () => {
      const results = await Promise.all([create({ username: 'twin' }), create({ username: 'twin' })]);
      assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    });
    test('reset-password rejects a non-string password', async () => {
      const target = addUser();
      const res = await app.as(admin, { admin: true }).post(`/admin/users/${target}/reset-password`, { tempPassword: 12345678 });
      assert.equal(res.status, 400);
    });
  });
});

const sleep = ms => new Promise(r => setTimeout(r, ms));
const legacyUser = (username, password) => query(
  "INSERT INTO users (username, password_hash, full_name) VALUES ($1, $2, 'Legacy User')",
  [username, bcrypt.hashSync(password, 4)]
);

describe('registration edge cases', () => {
  let app;
  before(async () => { app = await startApp({ '/auth': authRouter, '/admin': adminRouter }); });
  after(() => app.close());
  beforeEach(resetWorld);

  test('registration closing while the password is hashing is a 403 and creates nothing', async () => {
    const pending = app.anon.post('/auth/register', body({ username: 'late' }));
    await sleep(15); // bcrypt (cost 10) takes far longer than this
    query('UPDATE seasons SET registration_closes_at = $1 WHERE year = $2', [new Date(Date.now() - 1000).toISOString(), YEAR]);
    const res = await pending;
    assert.equal(res.status, 403);
    assert.equal(userCount(), 0);
    assert.equal(query('SELECT COUNT(*) AS n FROM season_entries').rows[0].n, 0);
  });

  describe('creating the first admin on an empty database', () => {
    const TOKEN = 'operator-secret-token';
    const generous = { perPair: 1e6, perIp: 1e6 };
    let boot;
    const start = async env => {
      await boot?.close();
      boot = await startApp({ '/auth': createAuthRouter({ env, limits: generous }) });
    };
    after(() => boot?.close());
    const pastDeadline = () => query('UPDATE seasons SET registration_closes_at = $1 WHERE year = $2',
      [new Date(Date.now() - HOUR).toISOString(), YEAR]);
    const reg = (name, extra = {}) => boot.anon.post('/auth/register', body({ username: name, ...extra }));
    const entries = () => query('SELECT COUNT(*) AS n FROM season_entries').rows[0].n;
    const PROD = { NODE_ENV: 'production', BOOTSTRAP_TOKEN: TOKEN };

    describe('in production', () => {
      beforeEach(() => start(PROD));

      test('anonymous sign-up cannot claim an empty database, even before the deadline', async () => {
        assert.equal((await reg('first')).status, 403);
        assert.equal(userCount(), 0);
      });

      test('a wrong token cannot either', async () => {
        assert.equal((await reg('first', { setupToken: 'guess' })).status, 403);
        assert.equal((await reg('first', { setupToken: 12345 })).status, 403);
        assert.equal(userCount(), 0);
      });

      test('the token creates the first admin and enrols them while sign-ups are open', async () => {
        const res = await reg('first', { setupToken: TOKEN });
        assert.equal(res.status, 200);
        assert.equal(adminCount(), 1);
        assert.equal(entries(), 1);
      });

      test('the status endpoint reports sign-ups closed until an account exists', async () => {
        assert.equal((await boot.anon.get('/auth/registration-status')).body.open, false);
        await reg('first', { setupToken: TOKEN });
        assert.equal((await boot.anon.get('/auth/registration-status')).body.open, true);
      });

      test('once an account exists players sign up as before, with no token', async () => {
        await reg('first', { setupToken: TOKEN });
        const res = await reg('second');
        assert.equal(res.status, 200);
        assert.equal(adminCount(), 1);
      });

      test('the token does not reopen sign-ups after the deadline', async () => {
        await reg('first', { setupToken: TOKEN });
        pastDeadline();
        assert.equal((await reg('second', { setupToken: TOKEN })).status, 403);
      });

      test('two simultaneous bootstrap requests make one admin', async () => {
        const results = await Promise.all([reg('alice', { setupToken: TOKEN }), reg('bobby', { setupToken: TOKEN })]);
        assert.deepEqual(results.map(r => r.status).sort(), [200, 200]); // both before the deadline: the second is an ordinary player
        assert.equal(adminCount(), 1);
      });

      test('two simultaneous bootstrap requests past the deadline make one account', async () => {
        pastDeadline();
        const results = await Promise.all([reg('alice', { setupToken: TOKEN }), reg('bobby', { setupToken: TOKEN })]);
        assert.deepEqual(results.map(r => r.status).sort(), [200, 403]);
        assert.equal(userCount(), 1);
        assert.equal(adminCount(), 1);
      });
    });

    test('production with no BOOTSTRAP_TOKEN configured cannot bootstrap at all', async () => {
      await start({ NODE_ENV: 'production' });
      assert.equal((await reg('first')).status, 403);
      assert.equal((await reg('first', { setupToken: '' })).status, 403);
      assert.equal(userCount(), 0);
    });

    describe('past the deadline', () => {
      beforeEach(async () => { await start({ BOOTSTRAP_TOKEN: TOKEN }); pastDeadline(); });

      test('without the token sign-up stays closed', async () => {
        assert.equal((await reg('first')).status, 403);
        assert.equal(userCount(), 0);
      });

      test('the token makes an admin who is not enrolled in the closed season', async () => {
        const res = await reg('first', { setupToken: TOKEN });
        assert.equal(res.status, 200);
        assert.equal(adminCount(), 1);
        assert.equal(entries(), 0, 'no season entry: the pool has locked');
        assert.equal(res.body.user.joined, false);
      });

      test('that admin is not eliminated for missing weeks they could not pick', async () => {
        await reg('first', { setupToken: TOKEN });
        addGame({ week: 1, home: 'Michigan', away: 'Akron Zips', status: 'complete', startsIn: -5 * HOUR, homeScore: 1, awayScore: 0 });
        addGame({ week: 2, home: 'Iowa', away: 'Akron Zips', startsIn: 24 * HOUR });
        applyEliminations(YEAR, new Set(), new Date());
        assert.equal(entries(), 0);
        assert.equal(getSeasonState().over, false);
      });
    });

    test('outside production, with no token configured, ordinary rules apply', async () => {
      await start({});
      assert.equal((await reg('first')).status, 200); // open before the deadline: first user is admin
      assert.equal(adminCount(), 1);
    });
  });

  describe('legacy data the unique index would normally prevent', () => {
    beforeEach(() => query('DROP INDEX IF EXISTS idx_users_username_nocase'));
    after(() => { query('DELETE FROM users'); ensureUsernameIndex(); });

    test('an account stored with padding can still log in with its exact name', async () => {
      legacyUser(' padded ', 'secret12');
      const res = await app.anon.post('/auth/login', { username: ' padded ', password: 'secret12' });
      assert.equal(res.status, 200);
      assert.equal(res.body.user.username, ' padded ');
    });

    test('two case-colliding accounts each log in with their own spelling and password', async () => {
      legacyUser('Sam', 'password-one');
      legacyUser('sam', 'password-two');
      assert.equal((await app.anon.post('/auth/login', { username: 'Sam', password: 'password-one' })).status, 200);
      assert.equal((await app.anon.post('/auth/login', { username: 'sam', password: 'password-two' })).status, 200);
      assert.equal((await app.anon.post('/auth/login', { username: 'Sam', password: 'password-two' })).status, 401);
    });

    test('an ambiguous spelling matches neither colliding account', async () => {
      legacyUser('Sam', 'password-one');
      legacyUser('sam', 'password-two');
      assert.equal((await app.anon.post('/auth/login', { username: 'SAM', password: 'password-one' })).status, 401);
    });

    test('with no index, simultaneous admin creates of two spellings still make one account', async () => {
      const admin = addUser({ admin: true });
      const as = app.as(admin, { admin: true });
      const results = await Promise.all(['Twin', 'twin'].map(username =>
        as.post('/admin/users', { username, fullName: 'Tw In', tempPassword: 'temp1234' })));
      assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
      assert.equal(query("SELECT COUNT(*) AS n FROM users WHERE username LIKE 'twin'").rows[0].n, 1);
    });
  });
});

describe('ensureUsernameIndex', () => {
  const memDb = (names) => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL)');
    for (const n of names) db.prepare('INSERT INTO users (username) VALUES (?)').run(n);
    return db;
  };
  test('creates the index on clean data', () => assert.equal(ensureUsernameIndex(memDb(['a', 'b'])), true));
  test('tolerates legacy case-colliding names, and says so', () => assert.equal(ensureUsernameIndex(memDb(['Sam', 'sam'])), false));
  test('does not swallow other failures', () => {
    assert.throws(() => ensureUsernameIndex(new DatabaseSync(':memory:')), /no such table/);
  });
});
