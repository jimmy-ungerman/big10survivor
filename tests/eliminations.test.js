import { resetWorld, addUser, addGame, addPick, finishGame, query, YEAR, HOUR } from './helpers.js';
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { applyEliminations } from '../src/jobs/scoreUpdater.js';
import { getChampion, getSeasonState, getWinners } from '../src/services/season.js';

const entry = id => query('SELECT * FROM season_entries WHERE user_id = $1 AND season = $2', [id, YEAR]).rows[0];
const resolved = (...weeks) => new Set(weeks.map(w => `${YEAR}-${w}`));
const NOW = () => new Date();

// A finished week-N game where the home team wins 20-10 (or loses, 10-20).
function finishedGame(week, home, { homeWins = true } = {}) {
  const g = addGame({ week, home, away: 'Akron Zips' });
  finishGame(g, homeWins ? 20 : 10, homeWins ? 10 : 20);
  return g;
}

describe('applyEliminations', () => {
  beforeEach(resetWorld);

  test('a loss eliminates the player in that week', () => {
    const [a, b] = [addUser(), addUser()];
    addPick(a, finishedGame(1, 'Michigan'), 'home', 'win');
    addPick(b, finishedGame(1, 'Iowa', { homeWins: false }), 'home', 'loss');
    applyEliminations(YEAR, resolved(1), NOW());
    assert.equal(entry(a).is_eliminated, 0);
    assert.equal(entry(b).is_eliminated, 1);
    assert.equal(entry(b).eliminated_week, 1);
  });

  test('a loss in a double-pick week eliminates even with a win alongside it', () => {
    const [a, b] = [addUser(), addUser()];
    addPick(a, finishedGame(1, 'Michigan'), 'home', 'win');
    addPick(b, finishedGame(1, 'Iowa'), 'home', 'win');
    addPick(b, finishedGame(1, 'Indiana', { homeWins: false }), 'home', 'loss');
    applyEliminations(YEAR, resolved(1), NOW());
    assert.equal(entry(b).is_eliminated, 1);
  });

  test('holds an elimination while another pick that week is still pending', () => {
    const [a, b] = [addUser(), addUser()];
    addPick(a, finishedGame(1, 'Michigan'), 'home', 'win');
    addPick(b, finishedGame(1, 'Indiana', { homeWins: false }), 'home', 'loss');
    addPick(b, addGame({ week: 1, home: 'Iowa', away: 'Akron Zips', startsIn: -HOUR, status: 'in_progress' }), 'home', 'pending');
    applyEliminations(YEAR, resolved(1), NOW());
    // Elimination is applied only once every pick that week has settled.
    assert.equal(entry(b).is_eliminated, 0);
  });

  test('a player who never picked is eliminated once the week has fully kicked off', () => {
    const [a, idle] = [addUser(), addUser()];
    addPick(a, finishedGame(1, 'Michigan'), 'home', 'win');
    applyEliminations(YEAR, resolved(1), NOW());
    assert.equal(entry(idle).is_eliminated, 1);
    assert.equal(entry(idle).eliminated_week, 1);
  });

  test('a player who joined after a week fully kicked off is not eliminated for it', () => {
    const [a, late] = [addUser(), addUser({ joinedAt: new Date(Date.now() - HOUR) })];
    addPick(a, finishedGame(1, 'Michigan'), 'home', 'win'); // week 1 ended 5h ago, before `late` joined
    applyEliminations(YEAR, resolved(1), NOW());
    assert.equal(entry(late).is_eliminated, 0);
  });

  test('a late joiner is still eliminated for a week that kicked off after they joined', () => {
    const [a, late] = [addUser(), addUser({ joinedAt: new Date(Date.now() - 10 * HOUR) })];
    addPick(a, finishedGame(1, 'Michigan'), 'home', 'win'); // week 1 ended 5h ago, after `late` joined
    applyEliminations(YEAR, resolved(1), NOW());
    assert.equal(entry(late).is_eliminated, 1);
    assert.equal(entry(late).eliminated_week, 1);
  });

  test("a cancelled game's listed kickoff does not extend a late joiner's liability", () => {
    // Week 1: one game played 5h ago, one cancelled game listed for 1h ago. `late` joined
    // 2h ago: after every game that could be picked, before the cancelled one's listed time.
    const [a, late] = [addUser(), addUser({ joinedAt: new Date(Date.now() - 2 * HOUR) })];
    addPick(a, finishedGame(1, 'Michigan'), 'home', 'win');
    addGame({ week: 1, home: 'Iowa', away: 'Akron Zips', startsIn: -HOUR, status: 'cancelled' });
    applyEliminations(YEAR, resolved(1), NOW());
    assert.equal(entry(late).is_eliminated, 0);
    assert.equal(entry(a).is_eliminated, 0);
  });

  test('a missing pick is not penalised while games can still be picked', () => {
    const [a, idle] = [addUser(), addUser()];
    addPick(a, addGame({ week: 1, home: 'Michigan', away: 'Akron Zips' }), 'home');
    addGame({ week: 1, home: 'Iowa', away: 'Akron Zips', startsIn: 30 * HOUR }); // still open
    applyEliminations(YEAR, resolved(), NOW());
    assert.equal(entry(idle).is_eliminated, 0);
  });

  test('catches up on several weeks oldest-first', () => {
    const [a, b] = [addUser(), addUser()];
    addPick(a, finishedGame(1, 'Michigan'), 'home', 'win');
    addPick(b, finishedGame(1, 'Iowa'), 'home', 'win');
    addPick(a, finishedGame(2, 'Indiana'), 'home', 'win');
    addPick(b, finishedGame(2, 'Maryland', { homeWins: false }), 'home', 'loss');
    applyEliminations(YEAR, resolved(1, 2), NOW());
    assert.equal(entry(b).eliminated_week, 2);
    assert.equal(entry(a).is_eliminated, 0);
  });

  test('an already-eliminated player keeps their elimination week', () => {
    const [a, b] = [addUser(), addUser()];
    addPick(a, finishedGame(1, 'Michigan'), 'home', 'win');
    addPick(b, finishedGame(1, 'Iowa', { homeWins: false }), 'home', 'loss');
    applyEliminations(YEAR, resolved(1), NOW());
    addPick(a, finishedGame(2, 'Indiana'), 'home', 'win');
    applyEliminations(YEAR, resolved(2), NOW());
    assert.equal(entry(b).eliminated_week, 1);
  });
});

describe('champion and winners', () => {
  beforeEach(resetWorld);

  test('last player standing is the champion once the week they outlasted is over', () => {
    const [a, b] = [addUser(), addUser()];
    addPick(a, finishedGame(1, 'Michigan'), 'home', 'win');
    addPick(b, finishedGame(1, 'Iowa', { homeWins: false }), 'home', 'loss');
    applyEliminations(YEAR, resolved(1), NOW());
    assert.equal(getChampion(YEAR), a);
    assert.equal(getSeasonState().over, true);
    assert.deepEqual(getWinners(YEAR), ['User 1']);
  });

  test('no champion while two players are still alive', () => {
    const [a, b] = [addUser(), addUser()];
    addPick(a, finishedGame(1, 'Michigan'), 'home', 'win');
    addPick(b, finishedGame(1, 'Iowa'), 'home', 'win');
    applyEliminations(YEAR, resolved(1), NOW());
    assert.equal(getChampion(YEAR), null);
    assert.equal(getSeasonState().over, false);
  });

  test('no champion with a single entrant', () => {
    addUser();
    assert.equal(getChampion(YEAR), null);
  });

  test('a tie for last standing has no champion and shares the win', () => {
    const [a, b, c] = [addUser(), addUser(), addUser()];
    addPick(a, finishedGame(1, 'Michigan'), 'home', 'win');
    addPick(b, finishedGame(1, 'Iowa'), 'home', 'win');
    addPick(c, finishedGame(1, 'Indiana', { homeWins: false }), 'home', 'loss');
    addPick(a, finishedGame(2, 'Maryland', { homeWins: false }), 'home', 'loss');
    addPick(b, finishedGame(2, 'Minnesota', { homeWins: false }), 'home', 'loss');
    applyEliminations(YEAR, resolved(1, 2), NOW());
    assert.equal(getChampion(YEAR), null);
    assert.deepEqual(getWinners(YEAR).sort(), ['User 1', 'User 2']);
  });
});
