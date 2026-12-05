import { resetWorld, addUser, addGame, addPick, finishGame, startApp, query, YEAR, HOUR } from './helpers.js';
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { parseStatus, parseEvents } from '../src/services/espn.js';
import { getCurrentWeek } from '../src/services/schedule.js';
import { getChampion, isSeasonOver } from '../src/services/season.js';
import { submitPick, PickError } from '../src/services/pickSubmission.js';
import { voidPicksOnCancelledGames, hasVoidedPick } from '../src/services/cancelledGames.js';
import { applyEliminations } from '../src/jobs/scoreUpdater.js';
import picksRouter from '../src/routes/picks.js';

const espn = (name, state, completed) => ({ type: { name, state, completed } });
const setStatus = (gameId, status) => query('UPDATE games SET status = $2 WHERE id = $1', [gameId, status]);
const pickCount = () => query('SELECT COUNT(*) AS n FROM picks').rows[0].n;
const entry = id => query('SELECT * FROM season_entries WHERE user_id = $1', [id]).rows[0];

describe('parseStatus', () => {
  const cases = [
    ['STATUS_SCHEDULED', 'pre', false, 'scheduled'],
    ['STATUS_IN_PROGRESS', 'in', false, 'in_progress'],
    ['STATUS_HALFTIME', 'in', false, 'in_progress'],
    ['STATUS_END_PERIOD', 'in', false, 'in_progress'],
    ['STATUS_DELAYED', 'in', false, 'in_progress'],
    ['STATUS_FINAL', 'post', true, 'complete'],
    ['STATUS_POSTPONED', 'post', false, 'postponed'],
    ['STATUS_CANCELED', 'post', false, 'cancelled'],
  ];
  for (const [name, state, completed, expected] of cases) {
    test(`${name} -> ${expected}`, () => assert.equal(parseStatus(espn(name, state, completed)), expected));
  }

  test('a game that ended without being completed is treated as postponed, not final', () => {
    assert.equal(parseStatus(espn('STATUS_SOMETHING_NEW', 'post', false)), 'postponed');
  });
  test('falls back to names when ESPN omits state', () => {
    assert.equal(parseStatus({ type: { name: 'STATUS_FINAL' } }), 'complete');
    assert.equal(parseStatus({ type: { name: 'STATUS_IN_PROGRESS' } }), 'in_progress');
    assert.equal(parseStatus({ type: { name: 'STATUS_SCHEDULED' } }), 'scheduled');
  });
  test('missing status is scheduled', () => {
    assert.equal(parseStatus(undefined), 'scheduled');
    assert.equal(parseStatus({}), 'scheduled');
  });
});

describe('parseEvents scores', () => {
  const event = (status, home = '17', away = '10') => ({
    id: '1', date: '2030-09-01T16:00Z', status,
    competitions: [{ competitors: [
      { homeAway: 'home', score: home, team: { displayName: 'Michigan Wolverines', abbreviation: 'MICH' } },
      { homeAway: 'away', score: away, team: { displayName: 'Purdue Boilermakers', abbreviation: 'PUR' } },
    ] }],
  });

  test('a halftime game keeps its live score', () => {
    const [g] = parseEvents([event(espn('STATUS_HALFTIME', 'in', false))]);
    assert.equal(g.status, 'in_progress');
    assert.equal(g.homeScore, 17);
  });
  test('postponed and cancelled games have no score', () => {
    for (const status of [espn('STATUS_POSTPONED', 'post', false), espn('STATUS_CANCELED', 'post', false)]) {
      const [g] = parseEvents([event(status, '0', '0')]);
      assert.equal(g.homeScore, null);
      assert.equal(g.awayScore, null);
    }
  });
});

describe('postponed and cancelled games', () => {
  beforeEach(resetWorld);

  test('a dead game no longer holds the current week', () => {
    const done = addGame({ week: 1, home: 'Michigan', away: 'Purdue' });
    const dead = addGame({ week: 1, home: 'Iowa', away: 'Indiana' });
    addGame({ week: 2, home: 'Ohio State', away: 'Rutgers', startsIn: 8 * 24 * HOUR });
    finishGame(done, 20, 10);
    assert.equal(getCurrentWeek(YEAR), 1); // `dead` is still scheduled
    for (const status of ['postponed', 'cancelled']) {
      setStatus(dead, status);
      assert.equal(getCurrentWeek(YEAR), 2, status);
    }
  });

  test('a live game still holds the week', () => {
    const live = addGame({ week: 1, home: 'Michigan', away: 'Purdue', startsIn: -HOUR, status: 'in_progress' });
    addGame({ week: 2, home: 'Ohio State', away: 'Rutgers', startsIn: 8 * 24 * HOUR });
    assert.equal(getCurrentWeek(YEAR), 1);
    setStatus(live, 'complete');
    assert.equal(getCurrentWeek(YEAR), 2);
  });

  test('picks cannot be made on a postponed or cancelled game', () => {
    const user = addUser(); addUser();
    for (const status of ['postponed', 'cancelled']) {
      const g = addGame({ week: 1, home: 'Michigan', away: 'Purdue' });
      setStatus(g, status);
      assert.throws(() => submitPick({ userId: user, gameId: g, pickedTeam: 'home' }),
        e => e instanceof PickError && e.status === 400 && new RegExp(status).test(e.message));
    }
  });

  test('a postponed game that gets rescheduled is open for picks again', () => {
    const user = addUser(); addUser();
    const g = addGame({ week: 1, home: 'Michigan', away: 'Purdue' });
    setStatus(g, 'postponed');
    setStatus(g, 'scheduled'); // what the daily ESPN refresh does once it has a new date
    assert.ok(submitPick({ userId: user, gameId: g, pickedTeam: 'home' }).pick.id);
  });

  describe('voiding picks on cancelled games', () => {
    test('removes the pick, frees the team, and records it', () => {
      const user = addUser(); addUser();
      const g = addGame({ week: 1, home: 'Michigan', away: 'Purdue' });
      addPick(user, g);
      setStatus(g, 'cancelled');
      assert.equal(voidPicksOnCancelledGames(), 1);
      assert.equal(pickCount(), 0);
      assert.equal(hasVoidedPick(user, YEAR, 1), true);
      // Michigan is usable again.
      const again = addGame({ week: 1, home: 'Michigan State', away: 'Akron Zips' });
      assert.ok(submitPick({ userId: user, gameId: again, pickedTeam: 'home' }).pick.id);
    });
    test('leaves picks on postponed games alone', () => {
      const user = addUser(); addUser();
      const g = addGame({ week: 1, home: 'Michigan', away: 'Purdue' });
      addPick(user, g);
      setStatus(g, 'postponed');
      assert.equal(voidPicksOnCancelledGames(), 0);
      assert.equal(pickCount(), 1);
    });
    test('is idempotent', () => {
      const user = addUser(); addUser();
      const g = addGame({ week: 1, home: 'Michigan', away: 'Purdue' });
      addPick(user, g);
      setStatus(g, 'cancelled');
      voidPicksOnCancelledGames();
      assert.equal(voidPicksOnCancelledGames(), 0);
      assert.equal(query('SELECT COUNT(*) AS n FROM voided_picks').rows[0].n, 1);
    });
    test('does not touch picks on normal games', () => {
      const user = addUser(); addUser();
      addPick(user, addGame({ week: 1, home: 'Michigan', away: 'Purdue' }));
      assert.equal(voidPicksOnCancelledGames(), 0);
      assert.equal(pickCount(), 1);
    });
  });

  describe('eliminations after a voided pick', () => {
    const resolved = new Set([`${YEAR}-1`]);

    test('a player whose only pick was voided is not eliminated for missing the week', () => {
      const [voidedUser, idle, winner] = [addUser(), addUser(), addUser()];
      const cancelled = addGame({ week: 1, home: 'Michigan', away: 'Purdue', startsIn: -3 * HOUR });
      const played = addGame({ week: 1, home: 'Ohio State', away: 'Rutgers' });
      addPick(voidedUser, cancelled);
      addPick(winner, played, 'home', 'win');
      finishGame(played, 20, 10);
      setStatus(cancelled, 'cancelled');
      voidPicksOnCancelledGames();
      applyEliminations(YEAR, resolved, new Date());
      assert.equal(entry(voidedUser).is_eliminated, 0, 'voided player stays in');
      assert.equal(entry(idle).is_eliminated, 1, 'a player who simply never picked is still out');
    });

    test('a leader whose last week was voided can still be champion', () => {
      const [leader, loser] = [addUser(), addUser()];
      const cancelled = addGame({ week: 2, home: 'Michigan', away: 'Purdue', startsIn: -3 * HOUR });
      const wk1 = addGame({ week: 1, home: 'Iowa', away: 'Indiana' });
      const wk2 = addGame({ week: 2, home: 'Ohio State', away: 'Rutgers' });
      addPick(leader, wk1, 'home', 'win'); finishGame(wk1, 20, 10);
      addPick(leader, cancelled);
      addPick(loser, wk1, 'away', 'loss'); // loses in week 1... then both play week 2
      addPick(loser, wk2, 'home', 'loss'); finishGame(wk2, 10, 20);
      query("UPDATE season_entries SET is_eliminated = 1, eliminated_week = 2 WHERE user_id = $1", [loser]);
      setStatus(cancelled, 'cancelled');
      voidPicksOnCancelledGames();
      assert.equal(getChampion(YEAR), leader);
    });
  });

  describe('season end', () => {
    function fullSeason(lastStatus) {
      for (let w = 1; w <= 13; w++) {
        const g = addGame({ week: w, home: 'Michigan', away: 'Purdue' });
        if (w < 13) finishGame(g, 20, 10); else { finishGame(g, 20, 10); setStatus(g, lastStatus); }
      }
    }
    test('a cancelled final game does not keep the season open', () => {
      addUser(); addUser();
      fullSeason('cancelled');
      assert.equal(isSeasonOver(YEAR), true);
    });
    test('a postponed final game does (it may still be played)', () => {
      addUser(); addUser();
      fullSeason('postponed');
      assert.equal(isSeasonOver(YEAR), false);
    });
  });
});

describe('voided pick notice', () => {
  let app;
  before(async () => { app = await startApp({ '/picks': picksRouter }); });
  after(() => app.close());
  beforeEach(resetWorld);

  test('GET /picks tells the player which picks were voided, and only theirs', async () => {
    const [user, other] = [addUser(), addUser()];
    const g = addGame({ week: 1, home: 'Michigan', away: 'Purdue' });
    addPick(user, g);
    setStatus(g, 'cancelled');
    voidPicksOnCancelledGames();
    const mine = await app.as(user).get('/picks');
    assert.deepEqual(mine.body.voided.map(v => v.picked_team_name), ['Michigan']);
    const theirs = await app.as(other).get('/picks');
    assert.deepEqual(theirs.body.voided, []);
  });
});

describe('updateScores (with a fake ESPN)', () => {
  beforeEach(resetWorld);
  const fakeEspn = results => async () => results;
  const gameRow = id => query('SELECT * FROM games WHERE id = $1', [id]).rows[0];
  const espnId = id => gameRow(id).espn_id;

  test('keeps a halftime score instead of reverting to scheduled', async () => {
    const { updateScores } = await import('../src/jobs/scoreUpdater.js');
    addUser(); addUser();
    const g = addGame({ week: 1, home: 'Michigan', away: 'Purdue', startsIn: -HOUR });
    await updateScores({ fetchScores: fakeEspn([{ espnId: espnId(g), status: 'in_progress', homeScore: 14, awayScore: 7 }]) });
    assert.equal(gameRow(g).status, 'in_progress');
    assert.equal(gameRow(g).home_score, 14);
  });

  test('a game ESPN reports cancelled voids its picks and the week moves on', async () => {
    const { updateScores } = await import('../src/jobs/scoreUpdater.js');
    const [user] = [addUser(), addUser()];
    const dead = addGame({ week: 1, home: 'Michigan', away: 'Purdue' });
    addGame({ week: 2, home: 'Ohio State', away: 'Rutgers', startsIn: 8 * 24 * HOUR });
    addPick(user, dead);
    await updateScores({ fetchScores: fakeEspn([{ espnId: espnId(dead), status: 'cancelled', homeScore: null, awayScore: null }]) });
    assert.equal(gameRow(dead).status, 'cancelled');
    assert.equal(pickCount(), 0);
    assert.equal(hasVoidedPick(user, YEAR, 1), true);
    assert.equal(getCurrentWeek(YEAR), 2);
  });
});
