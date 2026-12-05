import { resetWorld, addUser, startApp, query } from './helpers.js';
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import authRouter from '../src/routes/auth.js';
import adminRouter from '../src/routes/admin.js';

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
