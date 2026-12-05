import { resetWorld, addUser, startApp, tokenFor, query } from './helpers.js';
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import authRouter from '../src/routes/auth.js';

describe('GET /auth/me', () => {
  let app;
  before(async () => { app = await startApp({ '/auth': authRouter }); });
  after(() => app.close());
  beforeEach(resetWorld);

  const me = (token) => fetch(`http://127.0.0.1:${app.port}/auth/me`, {
    headers: token ? { cookie: `token=${token}` } : {},
  });

  test('returns the signed-in player', async () => {
    const id = addUser(); addUser();
    const res = await me(tokenFor(id));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).user.id, id);
  });

  test('no token and a garbage token are 401', async () => {
    assert.equal((await me()).status, 401);
    assert.equal((await me('not-a-token')).status, 401);
  });

  test('a valid token for a deleted account is a 401 that clears the stale cookie', async () => {
    const res = await me(tokenFor(999));
    assert.equal(res.status, 401);
    assert.match(res.headers.get('set-cookie') || '', /token=;/);
  });

  test('a database failure is a 5xx, not "signed out"', async () => {
    const id = addUser(); addUser();
    const token = tokenFor(id);
    query('ALTER TABLE users RENAME TO users_away');
    try {
      const res = await me(token);
      assert.ok(res.status >= 500, `expected a 5xx, got ${res.status}`);
    } finally {
      query('ALTER TABLE users_away RENAME TO users');
    }
  });
});
