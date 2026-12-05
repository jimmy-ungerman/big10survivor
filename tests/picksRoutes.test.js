import { resetWorld, addUser, addGame, addPick, startApp, query, HOUR, YEAR } from './helpers.js';
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import picksRouter from '../src/routes/picks.js';

describe('pick routes', () => {
  let app, user, other;
  before(async () => { app = await startApp({ '/picks': picksRouter }); });
  after(() => app.close());
  beforeEach(() => { resetWorld(); [user, other] = [addUser(), addUser()]; });

  describe('POST /picks', () => {
    test('creates a pick', async () => {
      const g = addGame({ home: 'Michigan', away: 'Purdue' });
      const res = await app.as(user).post('/picks', { gameId: g, pickedTeam: 'home' });
      assert.equal(res.status, 200);
      assert.equal(res.body.pick.picked_team_name, 'Michigan');
    });
    test('maps rule violations to their 4xx status and message', async () => {
      const locked = addGame({ home: 'Michigan', away: 'Purdue', startsIn: -HOUR, status: 'in_progress' });
      const res = await app.as(user).post('/picks', { gameId: locked, pickedTeam: 'home' });
      assert.equal(res.status, 400);
      assert.match(res.body.error, /locked/);
      assert.equal((await app.as(user).post('/picks', { gameId: 9999, pickedTeam: 'home' })).status, 404);
    });
    test('requires auth', async () => {
      assert.equal((await app.anon.post('/picks', { gameId: 1, pickedTeam: 'home' })).status, 401);
    });
  });

  describe('DELETE /picks/:id', () => {
    test('removes your own pick before kickoff', async () => {
      const id = addPick(user, addGame({ home: 'Michigan', away: 'Purdue' }));
      assert.equal((await app.as(user).del(`/picks/${id}`)).status, 200);
      assert.equal(query('SELECT id FROM picks WHERE id = $1', [id]).rows.length, 0);
    });
    test("cannot remove someone else's pick", async () => {
      const id = addPick(other, addGame({ home: 'Michigan', away: 'Purdue' }));
      assert.equal((await app.as(user).del(`/picks/${id}`)).status, 403);
      assert.equal(query('SELECT id FROM picks WHERE id = $1', [id]).rows.length, 1);
    });
    test('cannot remove a pick after kickoff', async () => {
      const id = addPick(user, addGame({ home: 'Michigan', away: 'Purdue', startsIn: -HOUR, status: 'in_progress' }));
      assert.equal((await app.as(user).del(`/picks/${id}`)).status, 400);
    });
    test('unknown pick is a 404', async () => {
      assert.equal((await app.as(user).del('/picks/9999')).status, 404);
    });
  });

  describe('GET /picks/my-teams', () => {
    test('splits the 18 teams into used and remaining', async () => {
      addPick(user, addGame({ home: 'Michigan', away: 'Akron Zips' }));
      addPick(user, addGame({ home: 'Ohio State', away: 'Akron Zips' }));
      const { body } = await app.as(user).get(`/picks/my-teams?season=${YEAR}`);
      assert.deepEqual(body.usedTeams.sort(), ['Michigan', 'Ohio State']);
      assert.equal(body.teamsUsed, 2);
      assert.equal(body.teamsRemaining, 16);
      assert.equal(body.remainingTeams.includes('Michigan'), false);
    });
    test('does not count another player\'s picks', async () => {
      addPick(other, addGame({ home: 'Michigan', away: 'Akron Zips' }));
      const { body } = await app.as(user).get(`/picks/my-teams?season=${YEAR}`);
      assert.equal(body.teamsUsed, 0);
    });
    test('season is required', async () => {
      assert.equal((await app.as(user).get('/picks/my-teams')).status, 400);
    });
  });
});
