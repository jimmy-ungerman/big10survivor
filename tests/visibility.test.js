import { resetWorld, addUser, addGame, addPick, finishGame, startApp, query, YEAR, HOUR } from './helpers.js';
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import picksRouter from '../src/routes/picks.js';
import leaderboardRouter from '../src/routes/leaderboard.js';

const names = res => res.body.picks.map(p => p.picked_team_name).sort();

describe('picks stay hidden until kickoff', () => {
  let app, alice, bob, carol, kickedOff, openBob, openCarol;

  before(async () => { app = await startApp({ '/picks': picksRouter, '/lb': leaderboardRouter }); });
  after(() => app.close());

  beforeEach(() => {
    resetWorld();
    [alice, bob, carol] = [addUser(), addUser(), addUser()];
    kickedOff = addGame({ home: 'Ohio State', away: 'Rutgers', startsIn: -HOUR, status: 'in_progress', homeScore: 7, awayScore: 3 });
    openBob = addGame({ home: 'Michigan', away: 'Illinois' });
    openCarol = addGame({ home: 'Penn State', away: 'Purdue', startsIn: 3 * HOUR });
    addPick(bob, kickedOff);
    addPick(bob, openBob);
    addPick(carol, openCarol);
  });

  describe('GET /picks', () => {
    test('others see only kicked-off picks, plus a hidden count', async () => {
      const res = await app.as(alice).get('/picks');
      assert.deepEqual(names(res), ['Ohio State']);
      assert.equal(res.body.hiddenCount, 2);
    });
    test('players always see their own open picks', async () => {
      const res = await app.as(bob).get('/picks');
      assert.deepEqual(names(res), ['Michigan', 'Ohio State']);
      assert.equal(res.body.hiddenCount, 1); // carol's
    });
    test('admins get no exception', async () => {
      const admin = addUser({ admin: true });
      const res = await app.as(admin, { admin: true }).get('/picks');
      assert.deepEqual(names(res), ['Ohio State']);
    });
    test('hiding is per game, not per week', async () => {
      // Once Michigan kicks off, bob's pick for it becomes visible, carol's stays hidden.
      query('UPDATE games SET commence_time = $2 WHERE id = $1', [openBob, new Date(Date.now() - 60e3).toISOString()]);
      const res = await app.as(alice).get('/picks');
      assert.deepEqual(names(res), ['Michigan', 'Ohio State']);
      assert.equal(res.body.hiddenCount, 1);
    });
    test('everything is visible once the week is over', async () => {
      for (const g of [kickedOff, openBob, openCarol]) finishGame(g, 10, 0);
      const res = await app.as(alice).get(`/picks?week=1&season=${YEAR}`);
      assert.equal(res.body.picks.length, 3);
      assert.equal(res.body.hiddenCount, 0);
    });
    test('requires auth', async () => {
      assert.equal((await app.anon.get('/picks')).status, 401);
    });
  });

  describe('GET /leaderboard', () => {
    const row = (res, id) => res.body.leaderboard.find(p => p.id === id);

    test('other players expose only kicked-off picks', async () => {
      const res = await app.as(alice).get('/lb');
      assert.deepEqual(row(res, bob).usedTeams, ['Ohio State']);
      assert.equal(row(res, bob).hiddenPickCount, 1);
      assert.equal(row(res, bob).currentWeekPicks.length, 1);
    });
    test('a hidden pick does not leak through derived fields', async () => {
      const res = await app.as(alice).get('/lb');
      const carolRow = row(res, carol);
      assert.deepEqual(carolRow.usedTeams, []);
      assert.deepEqual(carolRow.teamHistory, []);
      assert.ok(carolRow.remainingTeams.includes('Penn State'));
      assert.equal(carolRow.teamsRemaining, 18);
      assert.equal(carolRow.hiddenPickCount, 1);
    });
    test('your own row is complete', async () => {
      const res = await app.as(bob).get('/lb');
      assert.deepEqual(row(res, bob).usedTeams.sort(), ['Michigan', 'Ohio State']);
      assert.equal(row(res, bob).hiddenPickCount, 0);
    });
  });
});
