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

  describe('validation', () => {
    const save = (planData, extra = {}) => app.as(alice).put('/plan', { season: YEAR, planData, userId: alice, ...extra });
    const seeded = async () => { await save({ 1: ['Michigan'], 2: ['Iowa'] }); return rows(alice); };

    test('a good plan, including a double week and an empty week, is stored', async () => {
      const res = await save({ 1: ['Michigan', 'Ohio State'], 2: [], 3: ['Iowa'] });
      assert.equal(res.status, 200);
      assert.deepEqual(rows(alice), ['1:Michigan', '1:Ohio State', '3:Iowa']);
    });

    test('each of these is a 400 that leaves the existing plan exactly as it was', async () => {
      const before = await seeded();
      const bad = {
        'week 0': { 0: ['Michigan'] },
        'week past the season': { 14: ['Michigan'] },
        'week that is not a number': { first: ['Michigan'] },
        'fractional week': { '1.5': ['Michigan'] },
        'negative week': { '-1': ['Michigan'] },
        'teams that are not a list': { 1: 'Michigan' },
        'three teams in a week': { 1: ['Michigan', 'Iowa', 'Purdue'] },
        'a team that is not in the Big Ten': { 1: ['Akron'] },
        'a team name that is not a string': { 1: [42] },
        'the same team twice in a week': { 1: ['Michigan', 'Michigan'] },
        'the same team in two weeks': { 1: ['Michigan'], 2: ['Michigan'] },
        'a plan that is a list': [['Michigan']],
        'padded week keys that collapse to the same week': { 1: ['Michigan', 'Iowa'], '01': ['Ohio State'] },
        'a padded week key': { '01': ['Michigan'] },
        'a week key with a sign': { '+1': ['Michigan'] },
        'a week key with spaces': { ' 1': ['Michigan'] },
      };
      for (const [label, planData] of Object.entries(bad)) {
        const res = await save(planData);
        assert.equal(res.status, 400, label);
        assert.deepEqual(rows(alice), before, `${label} must not touch the stored plan`);
      }
    });

    test('a season that is not a whole number is refused', async () => {
      assert.equal((await save({ 1: ['Michigan'] }, { season: 'abc' })).status, 400);
      assert.equal((await save({ 1: ['Michigan'] }, { season: 2027.5 })).status, 400);
    });

    test('the error says what is wrong', async () => {
      assert.match((await save({ 20: ['Michigan'] })).body.error, /week/i);
      assert.match((await save({ 1: ['Akron'] })).body.error, /Akron/);
    });
  });

  test('requires auth and a plan', async () => {
    assert.equal((await app.anon.put('/plan', { season: YEAR, planData: {} })).status, 401);
    assert.equal((await app.as(alice).put('/plan', { season: YEAR })).status, 400);
  });
});
