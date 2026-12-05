import { resetWorld, addUser, addGame, addPick, finishGame, startApp, query, YEAR, HOUR } from './helpers.js';
import { test, describe, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { updateScores, applyEliminations } from '../src/jobs/scoreUpdater.js';
import { fetchLiveScores } from '../src/services/espn.js';
import { cacheStats } from '../src/db/index.js';
import { getSeasonState, getWinnerIds } from '../src/services/season.js';
import leaderboardRouter from '../src/routes/leaderboard.js';

const MINUTE = 60 * 1000;

describe('which games the score poller asks ESPN about', () => {
  beforeEach(resetWorld);

  // Records what the poller would ask ESPN for.
  const spy = () => {
    const calls = [];
    const fetchScores = async (ids, season, options) => { calls.push({ ids: [...ids].sort(), weeks: options?.weeks }); return []; };
    return { calls, fetchScores };
  };
  const espnId = id => query('SELECT espn_id FROM games WHERE id = $1', [id]).rows[0].espn_id;

  test('on a day with nothing about to start or in progress, ESPN is not called at all', async () => {
    addUser(); addUser();
    addGame({ week: 5, home: 'Michigan', away: 'Purdue', startsIn: 2 * 24 * HOUR });
    addGame({ week: 6, home: 'Iowa', away: 'Indiana', startsIn: 9 * 24 * HOUR });
    const { calls, fetchScores } = spy();
    await updateScores({ fetchScores });
    assert.equal(calls.length, 0);
  });

  test('a game about to kick off is polled, and only its week is requested', async () => {
    addUser(); addUser();
    const soon = addGame({ week: 5, home: 'Michigan', away: 'Purdue', startsIn: 5 * MINUTE });
    addGame({ week: 5, home: 'Iowa', away: 'Indiana', startsIn: 8 * HOUR });      // same week, much later: not yet
    addGame({ week: 6, home: 'Ohio State', away: 'Rutgers', startsIn: 8 * HOUR }); // another week: no
    const { calls, fetchScores } = spy();
    await updateScores({ fetchScores });
    assert.deepEqual(calls, [{ ids: [espnId(soon)], weeks: [5] }]);
  });

  test('the lead is long enough to hear about a day-of cancellation before kickoff', async () => {
    addUser(); addUser();
    const morning = addGame({ week: 5, home: 'Michigan', away: 'Purdue', startsIn: 2.5 * HOUR });
    const evening = addGame({ week: 5, home: 'Iowa', away: 'Indiana', startsIn: 3.5 * HOUR });
    const { calls, fetchScores } = spy();
    await updateScores({ fetchScores });
    assert.deepEqual(calls, [{ ids: [espnId(morning)], weeks: [5] }]);
    void evening;
  });

  test('a game in progress is polled', async () => {
    addUser(); addUser();
    const live = addGame({ week: 5, home: 'Michigan', away: 'Purdue', startsIn: -2 * HOUR, status: 'in_progress' });
    const { calls, fetchScores } = spy();
    await updateScores({ fetchScores });
    assert.deepEqual(calls, [{ ids: [espnId(live)], weeks: [5] }]);
  });

  test("a game whose kickoff has passed but that ESPN hasn't marked live yet is still polled", async () => {
    addUser(); addUser();
    const lagging = addGame({ week: 5, home: 'Michigan', away: 'Purdue', startsIn: -3 * HOUR, status: 'scheduled' });
    const { calls, fetchScores } = spy();
    await updateScores({ fetchScores });
    assert.deepEqual(calls, [{ ids: [espnId(lagging)], weeks: [5] }]);
  });

  test('a game that should have finished a day ago is left to the daily schedule refresh', async () => {
    addUser(); addUser();
    addGame({ week: 5, home: 'Michigan', away: 'Purdue', startsIn: -30 * HOUR, status: 'scheduled' });
    addGame({ week: 5, home: 'Iowa', away: 'Indiana', startsIn: -30 * HOUR, status: 'in_progress' });
    const { calls, fetchScores } = spy();
    await updateScores({ fetchScores });
    assert.equal(calls.length, 0);
  });

  test('a postponed game is polled like any other, so a same-day resume is seen; finished and cancelled games are not', async () => {
    addUser(); addUser();
    finishGame(addGame({ week: 5, home: 'Michigan', away: 'Purdue' }), 20, 10);
    const postponed = addGame({ week: 6, home: 'Iowa', away: 'Indiana', startsIn: -HOUR, status: 'postponed' });
    addGame({ week: 5, home: 'Ohio State', away: 'Rutgers', startsIn: -HOUR, status: 'cancelled' });
    const { calls, fetchScores } = spy();
    await updateScores({ fetchScores });
    assert.deepEqual(calls, [{ ids: [espnId(postponed)], weeks: [6] }]);   // its id and its week, nothing else
  });

  test('a postponed game that starts more than the lead time away is not polled', async () => {
    addUser(); addUser();
    addGame({ week: 5, home: 'Michigan', away: 'Purdue', startsIn: 8 * HOUR, status: 'postponed' });
    addGame({ week: 6, home: 'Iowa', away: 'Indiana', startsIn: 3 * 24 * HOUR, status: 'postponed' });
    const { calls, fetchScores } = spy();
    await updateScores({ fetchScores });
    assert.equal(calls.length, 0);
  });

  test('a postponed game inside the lead time is polled, and one long past is left to the daily refresh', async () => {
    addUser(); addUser();
    const soon = addGame({ week: 5, home: 'Michigan', away: 'Purdue', startsIn: 2 * HOUR, status: 'postponed' });
    addGame({ week: 6, home: 'Iowa', away: 'Indiana', startsIn: -30 * HOUR, status: 'postponed' }); // past the give-up point
    const { calls, fetchScores } = spy();
    await updateScores({ fetchScores });
    assert.deepEqual(calls, [{ ids: [espnId(soon)], weeks: [5] }]);
  });

  test('a finished game or a cancelled one is never polled, however close its kickoff', async () => {
    addUser(); addUser();
    finishGame(addGame({ week: 5, home: 'Michigan', away: 'Purdue' }), 20, 10);
    addGame({ week: 5, home: 'Ohio State', away: 'Rutgers', startsIn: -HOUR, status: 'cancelled' });
    addGame({ week: 6, home: 'Iowa', away: 'Indiana', startsIn: 5 * MINUTE, status: 'cancelled' });
    const { calls, fetchScores } = spy();
    await updateScores({ fetchScores });
    assert.equal(calls.length, 0);
  });

  test('games in several weeks ask for each week once, in order', async () => {
    addUser(); addUser();
    const ids = [
      addGame({ week: 6, home: 'Michigan', away: 'Purdue', startsIn: -HOUR, status: 'in_progress' }),
      addGame({ week: 5, home: 'Iowa', away: 'Indiana', startsIn: -HOUR, status: 'in_progress' }),
      addGame({ week: 5, home: 'Ohio State', away: 'Rutgers', startsIn: 2 * MINUTE }),
    ];
    const { calls, fetchScores } = spy();
    await updateScores({ fetchScores });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].weeks, [5, 6]);
    assert.deepEqual(calls[0].ids, ids.map(espnId).sort());
  });

  test('picks on finished games still resolve when there is nothing to poll', async () => {
    const [user] = [addUser(), addUser()];
    const g = addGame({ week: 5, home: 'Michigan', away: 'Purdue' });
    addPick(user, g);
    finishGame(g, 20, 10);
    const { calls, fetchScores } = spy();
    await updateScores({ fetchScores });
    assert.equal(calls.length, 0);
    assert.equal(query('SELECT result FROM picks WHERE user_id = $1', [user]).rows[0].result, 'win');
  });

  test('the poll still stores what ESPN returns', async () => {
    addUser(); addUser();
    const live = addGame({ week: 5, home: 'Michigan', away: 'Purdue', startsIn: -HOUR, status: 'in_progress' });
    await updateScores({ fetchScores: async () => [{ espnId: espnId(live), status: 'in_progress', homeScore: 14, awayScore: 3 }] });
    assert.equal(query('SELECT home_score FROM games WHERE id = $1', [live]).rows[0].home_score, 14);
  });
});

describe('fetchLiveScores', () => {
  const ok = events => ({ data: { events } });
  const event = id => ({ id, date: '2030-09-01T16:00Z', status: { type: { state: 'in' } }, competitions: [{ competitors: [
    { homeAway: 'home', score: '7', team: { displayName: 'Michigan Wolverines', abbreviation: 'M' } },
    { homeAway: 'away', score: '3', team: { displayName: 'Purdue Boilermakers', abbreviation: 'P' } }] }] });
  const recorder = (byWeek = {}) => {
    const weeks = [];
    const http = async url => { const w = Number(/week=(\d+)&/.exec(url)[1]); weeks.push(w); return ok(byWeek[w] ?? []); };
    return { http, weeks };
  };

  test('asks only for the weeks it is told to', async () => {
    const { http, weeks } = recorder({ 6: [event('A')] });
    const found = await fetchLiveScores(['A'], 2027, { weeks: [5, 6], http, retryDelayMs: 0 });
    assert.deepEqual(weeks, [5, 6]);
    assert.deepEqual(found.map(g => g.espnId), ['A']);
  });

  test('stops as soon as every game has been found', async () => {
    const { http, weeks } = recorder({ 5: [event('A'), event('B')] });
    await fetchLiveScores(['A', 'B'], 2027, { weeks: [5, 6, 7], http, retryDelayMs: 0 });
    assert.deepEqual(weeks, [5]);
  });

  test('without a list of weeks it still walks the whole season, as before', async () => {
    const { http, weeks } = recorder();
    await fetchLiveScores(['A'], 2027, { http, retryDelayMs: 0 });
    assert.deepEqual(weeks, Array.from({ length: 15 }, (_, i) => i + 1));
  });

  test('ignores games it was not asked about', async () => {
    const { http } = recorder({ 5: [event('A'), event('NOT-ASKED')] });
    const found = await fetchLiveScores(['A'], 2027, { weeks: [5], http, retryDelayMs: 0 });
    assert.deepEqual(found.map(g => g.espnId), ['A']);
  });
});

describe('the leaderboard does not query per player', () => {
  let app;
  before(async () => { app = await startApp({ '/lb': leaderboardRouter }); });
  after(() => app.close());
  beforeEach(resetWorld);

  const statementsFor = async (viewer) => {
    await app.as(viewer).get('/lb');                      // warm the statement cache
    const before = cacheStats();
    const res = await app.as(viewer).get('/lb');
    const after = cacheStats();
    return { statements: after.hits + after.misses - before.hits - before.misses, players: res.body.leaderboard.length };
  };
  const populate = count => {
    const games = [addGame({ week: 1, home: 'Michigan', away: 'Purdue', startsIn: -3 * HOUR }), addGame({ week: 1, home: 'Iowa', away: 'Indiana', startsIn: -3 * HOUR })];
    const users = Array.from({ length: count }, () => addUser());
    users.forEach((u, i) => { addPick(u, games[i % 2]); });
    return users;
  };

  test('the number of statements is the same for 3 players as for 30', async () => {
    const small = await statementsFor(populate(3)[0]);
    resetWorld();
    const large = await statementsFor(populate(30)[0]);
    assert.equal(small.players, 3);
    assert.equal(large.players, 30);
    assert.equal(large.statements, small.statements, `3 players: ${small.statements}, 30 players: ${large.statements}`);
  });

  test("each player still gets their own picks and nobody else's", async () => {
    const users = populate(6);
    const { body } = await app.as(users[0]).get('/lb');
    for (const row of body.leaderboard) {
      const expected = query('SELECT COUNT(*) AS n FROM picks WHERE user_id = $1', [row.id]).rows[0].n;
      // other players' picks are visible once their game has kicked off, which these have
      assert.equal(row.usedTeams.length, expected, `player ${row.id}`);
    }
  });
});

describe('the season state', () => {
  beforeEach(resetWorld);

  test('carries the winners\' ids, so a caller does not have to work them out a second time', () => {
    const [winner, loser] = [addUser(), addUser()];
    const g1 = addGame({ week: 1, home: 'Michigan', away: 'Purdue' }), g2 = addGame({ week: 1, home: 'Iowa', away: 'Indiana' });
    finishGame(g1, 20, 10); finishGame(g2, 10, 20);
    addPick(winner, g1, 'home', 'win'); addPick(loser, g2, 'home', 'loss');
    applyEliminations(YEAR, new Set([`${YEAR}-1`]), new Date());
    const state = getSeasonState();
    assert.equal(state.over, true);
    assert.deepEqual(state.winnerIds, [winner]);
    assert.deepEqual(state.winnerIds, getWinnerIds(YEAR));
  });

  test('has no winners while the season is still going', () => {
    addUser(); addUser();
    assert.deepEqual(getSeasonState().winnerIds, []);
  });
});
