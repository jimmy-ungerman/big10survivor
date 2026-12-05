import { resetWorld, addUser, startApp, query, YEAR } from './helpers.js';
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import planRouter from '../src/routes/plan.js';

const rows = userId => query(
  'SELECT week_number, team_name FROM planned_picks WHERE user_id = $1 ORDER BY week_number', [userId]
).rows.map(r => `${r.week_number}:${r.team_name}`);

describe('PUT /plan', () => {
  let app, alice, bob;
  before(async () => { app = await startApp({ '/plan': planRouter }); });
  after(() => app.close());
  beforeEach(() => { resetWorld(); [alice, bob] = [addUser(), addUser()]; });

  test('replaces the signed-in player\'s plan', async () => {
    const as = app.as(alice);
    assert.equal((await as.put('/plan', { season: YEAR, planData: { 1: ['Michigan'] }, userId: alice })).status, 200);
    assert.equal((await as.put('/plan', { season: YEAR, planData: { 2: ['Iowa'] }, userId: alice })).status, 200);
    assert.deepEqual(rows(alice), ['2:Iowa']);
  });

  test("refuses a save made for a different player, and leaves that player's plan alone", async () => {
    await app.as(bob).put('/plan', { season: YEAR, planData: { 1: ['Purdue'] }, userId: bob });
    // alice's queued save, finishing after bob signed in: bob's cookie, alice's id
    const res = await app.as(bob).put('/plan', { season: YEAR, planData: { 5: ['Iowa'] }, userId: alice });
    assert.equal(res.status, 409);
    assert.deepEqual(rows(bob), ['1:Purdue']);
    assert.deepEqual(rows(alice), []);
  });

  test('still accepts a save that does not name a player (older clients)', async () => {
    assert.equal((await app.as(alice).put('/plan', { season: YEAR, planData: { 1: ['Iowa'] } })).status, 200);
    assert.deepEqual(rows(alice), ['1:Iowa']);
  });

  test('requires auth and a plan', async () => {
    assert.equal((await app.anon.put('/plan', { season: YEAR, planData: {} })).status, 401);
    assert.equal((await app.as(alice).put('/plan', { season: YEAR })).status, 400);
  });
});
