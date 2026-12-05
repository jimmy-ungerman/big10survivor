import { resetWorld, addUser, addGame, startApp } from './helpers.js';
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { resolveJwtSecret, DEV_JWT_SECRET } from '../src/config.js';
import gamesRouter from '../src/routes/games.js';

describe('resolveJwtSecret', () => {
  test('production refuses to start without a secret', () => {
    assert.throws(() => resolveJwtSecret({ NODE_ENV: 'production' }), /JWT_SECRET must be set/);
    assert.throws(() => resolveJwtSecret({ NODE_ENV: 'production', JWT_SECRET: '' }), /JWT_SECRET must be set/);
  });
  test('production refuses the well-known dev secret', () => {
    assert.throws(() => resolveJwtSecret({ NODE_ENV: 'production', JWT_SECRET: DEV_JWT_SECRET }), /JWT_SECRET must be set/);
  });
  test('production accepts a real secret', () => {
    assert.equal(resolveJwtSecret({ NODE_ENV: 'production', JWT_SECRET: 'a'.repeat(43) }), 'a'.repeat(43));
  });
  test('outside production a missing or blank secret falls back to the dev one', () => {
    assert.equal(resolveJwtSecret({}), DEV_JWT_SECRET);
    assert.equal(resolveJwtSecret({ NODE_ENV: 'development', JWT_SECRET: '' }), DEV_JWT_SECRET);
  });
  test('outside production a provided secret is used', () => {
    assert.equal(resolveJwtSecret({ JWT_SECRET: 'mine' }), 'mine');
  });
});

describe('POST /games/refresh is admin-only', () => {
  let app, player, admin;
  before(async () => { app = await startApp({ '/games': gamesRouter }); });
  after(() => app.close());
  beforeEach(() => { resetWorld(); player = addUser(); admin = addUser({ admin: true }); });

  test('rejects a request with no token', async () => {
    assert.equal((await app.anon.post('/games/refresh')).status, 401);
  });
  test('rejects a signed-in non-admin', async () => {
    const res = await app.as(player).post('/games/refresh');
    assert.equal(res.status, 403);
    assert.match(res.body.error, /Admin/);
  });
  test('rejects an admin token signed with the public dev secret', async () => {
    const forged = jwt.sign({ userId: admin, username: 'x', isAdmin: true }, DEV_JWT_SECRET);
    const res = await fetch(`http://127.0.0.1:${app.port}/games/refresh`, {
      method: 'POST', headers: { cookie: `token=${forged}` },
    });
    assert.equal(res.status, 401);
  });
  test('rejects an expired admin token', async () => {
    const expired = jwt.sign({ userId: admin, username: 'x', isAdmin: true }, process.env.JWT_SECRET, { expiresIn: -10 });
    const res = await fetch(`http://127.0.0.1:${app.port}/games/refresh`, {
      method: 'POST', headers: { cookie: `token=${expired}` },
    });
    assert.equal(res.status, 401);
  });
  test('the other game routes stay public', async () => {
    addGame({ home: 'Michigan', away: 'Purdue' }); // a seeded season, so no ESPN call is made
    const res = await app.anon.get('/games/schedule');
    assert.equal(res.status, 200);
  });
});
