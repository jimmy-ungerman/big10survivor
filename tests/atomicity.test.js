// Each test makes a database trigger fail partway through a multi-step write and checks
// that nothing of it is left behind. (Without transactions these all leave half the work.)
import { resetWorld, addUser, addGame, addPick, finishGame, startApp, query, YEAR, HOUR } from './helpers.js';
import { test, describe, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { voidPicksOnCancelledGames } from '../src/services/cancelledGames.js';
import { updateScores, applyEliminations } from '../src/jobs/scoreUpdater.js';
import { submitPick } from '../src/services/pickSubmission.js';
import { applyPlannedPicks } from '../src/jobs/autoPicker.js';
import authRouter from '../src/routes/auth.js';
import adminRouter from '../src/routes/admin.js';
import planRouter from '../src/routes/plan.js';

const n = sql => query(sql).rows[0].n;
let triggers = [];
const failWhen = (name, ddl) => { query(`CREATE TRIGGER ${name} ${ddl}`); triggers.push(name); };
const ABORT = "BEGIN SELECT RAISE(ABORT, 'injected failure'); END";

beforeEach(() => { for (const t of triggers) query(`DROP TRIGGER IF EXISTS ${t}`); triggers = []; resetWorld(); });
after(() => { for (const t of triggers) query(`DROP TRIGGER IF EXISTS ${t}`); });

const quiet = () => mock.method(console, 'error', () => {});

describe('submitPick', () => {
  test('is atomic: a failure after the insert leaves nothing behind', () => {
    const user = addUser();
    const g = addGame({ week: 1, home: 'Michigan', away: 'Purdue' });
    // The pick vanishes straight after insert, so building the result fails; the
    // marker row written in the same trigger must go with the transaction.
    failWhen('tr_pick_atomic', `AFTER INSERT ON picks BEGIN
      INSERT INTO split_votes (user_id, season, week_number, vote) VALUES (NEW.user_id, NEW.season, NEW.week_number, 1);
      DELETE FROM picks WHERE id = NEW.id; END`);
    assert.throws(() => submitPick({ userId: user, gameId: g, pickedTeam: 'home' }), TypeError);
    assert.equal(n('SELECT COUNT(*) AS n FROM split_votes'), 0);
  });
});

describe('a failure partway through leaves nothing half done', () => {
  test('voiding cancelled picks', () => {
    const [a, b] = [addUser(), addUser()];
    const g = addGame({ week: 1, home: 'Michigan', away: 'Purdue', status: 'cancelled' });
    addPick(a, g); addPick(b, g);
    failWhen('t_void', `BEFORE DELETE ON picks WHEN OLD.user_id = ${b} ${ABORT}`);
    assert.throws(() => voidPicksOnCancelledGames(), /injected failure/);
    assert.equal(n('SELECT COUNT(*) AS n FROM picks'), 2);
    assert.equal(n('SELECT COUNT(*) AS n FROM voided_picks'), 0);
  });

  test("resolving a finished week's pending picks", async () => {
    const [a, b] = [addUser(), addUser()];
    const g1 = addGame({ week: 1, home: 'Michigan', away: 'Purdue' });
    const g2 = addGame({ week: 1, home: 'Iowa', away: 'Indiana' });
    finishGame(g1, 20, 10); finishGame(g2, 20, 10);
    const p1 = addPick(a, g1), p2 = addPick(b, g2);
    failWhen('t_resolve', `BEFORE UPDATE ON picks WHEN OLD.id = ${p2} ${ABORT}`);
    const err = quiet();
    await updateScores({ fetchScores: async () => [] });
    err.mock.restore();
    assert.equal(n(`SELECT COUNT(*) AS n FROM picks WHERE result = 'pending'`), 2); // the first win was not kept
    void p1;
  });

  test('a loss whose elimination failed is retried on the next poll, not forgotten', async () => {
    const [winner, loser] = [addUser(), addUser()];
    const g = addGame({ week: 1, home: 'Michigan', away: 'Purdue' });
    finishGame(g, 20, 10);                       // home wins
    addPick(winner, g, 'home'); addPick(loser, g, 'away');
    const eliminated = () => query('SELECT is_eliminated AS e, eliminated_week AS w FROM season_entries WHERE user_id = $1', [loser]).rows[0];

    // The pick results are stored, then applying the eliminations fails.
    failWhen('t_elim_retry', `BEFORE UPDATE ON season_entries WHEN OLD.user_id = ${loser} ${ABORT}`);
    const err = quiet();
    await updateScores({ fetchScores: async () => [] });
    err.mock.restore();
    assert.equal(n(`SELECT COUNT(*) AS n FROM picks WHERE result = 'pending'`), 2, 'results must not be kept without their eliminations');
    assert.equal(eliminated().e, 0);

    // Next poll, the failure is gone: the loser must now be eliminated.
    query('DROP TRIGGER t_elim_retry');
    await updateScores({ fetchScores: async () => [] });
    assert.deepEqual({ ...eliminated() }, { e: 1, w: 1 });
    assert.equal(query('SELECT result FROM picks WHERE user_id = $1', [loser]).rows[0].result, 'loss');
  });

  test('storing a poll of live scores', async () => {
    addUser(); addUser();
    const [g1, g2] = [addGame({ week: 1, home: 'Michigan', away: 'Purdue' }), addGame({ week: 1, home: 'Iowa', away: 'Indiana' })];
    const id = g => query('SELECT espn_id FROM games WHERE id = $1', [g]).rows[0].espn_id;
    failWhen('t_scores', `BEFORE UPDATE ON games WHEN OLD.id = ${g2} ${ABORT}`);
    const err = quiet();
    await updateScores({ fetchScores: async () => [
      { espnId: id(g1), status: 'in_progress', homeScore: 7, awayScore: 0 },
      { espnId: id(g2), status: 'in_progress', homeScore: 3, awayScore: 0 },
    ] });
    err.mock.restore();
    assert.equal(query('SELECT status FROM games WHERE id = $1', [g1]).rows[0].status, 'scheduled');
  });

  test("applying a week's eliminations", () => {
    const [a, b, c] = [addUser(), addUser(), addUser()];
    const g1 = addGame({ week: 1, home: 'Michigan', away: 'Purdue' }), g2 = addGame({ week: 1, home: 'Iowa', away: 'Indiana' });
    finishGame(g1, 10, 20); finishGame(g2, 10, 20);
    addPick(a, g1, 'home', 'loss'); addPick(b, g2, 'home', 'loss');
    failWhen('t_elim', `BEFORE UPDATE ON season_entries WHEN OLD.user_id = ${b} ${ABORT}`);
    assert.throws(() => applyEliminations(YEAR, new Set([`${YEAR}-1`]), new Date()), /injected failure/);
    assert.equal(n('SELECT COUNT(*) AS n FROM season_entries WHERE is_eliminated = 1'), 0);
    void c;
  });

  test('a planned pick and the removal of its plan', async () => {
    const user = addUser(); addUser();
    addGame({ week: 1, home: 'Michigan', away: 'Purdue', startsIn: 2 * HOUR });
    query('INSERT INTO planned_picks (user_id, season, week_number, team_name) VALUES ($1, $2, 1, $3)', [user, YEAR, 'Michigan']);
    failWhen('t_plan', `BEFORE DELETE ON planned_picks ${ABORT}`);
    const err = quiet();
    await applyPlannedPicks();
    err.mock.restore();
    assert.equal(n('SELECT COUNT(*) AS n FROM picks'), 0);           // no pick without its plan being consumed
    assert.equal(n('SELECT COUNT(*) AS n FROM planned_picks'), 1);   // so it is retried next time
  });
});

describe('a failure while creating an account leaves no account behind', () => {
  let app;
  before(async () => { app = await startApp({ '/auth': authRouter, '/admin': adminRouter, '/plan': planRouter }); });
  after(() => app.close());

  test('signing up', async () => {
    failWhen('t_signup', `BEFORE INSERT ON season_entries ${ABORT}`);
    const err = quiet();
    const res = await app.anon.post('/auth/register', { username: 'newbie', password: 'hunter22x', fullName: 'New Bie' });
    err.mock.restore();
    assert.equal(res.status, 500);
    assert.equal(n('SELECT COUNT(*) AS n FROM users'), 0);
  });

  test('an admin adding a player', async () => {
    const admin = addUser({ admin: true });
    const before = n('SELECT COUNT(*) AS n FROM users');
    failWhen('t_admin', `BEFORE INSERT ON season_entries WHEN NEW.user_id != ${admin} ${ABORT}`);
    const err = quiet();
    const res = await app.as(admin, { admin: true }).post('/admin/users', { username: 'added', fullName: 'Added One', tempPassword: 'temporary1' });
    err.mock.restore();
    assert.equal(res.status, 500);
    assert.equal(n('SELECT COUNT(*) AS n FROM users'), before);
  });

  test('saving a plan keeps the old one if storing the new one fails', async () => {
    const user = addUser(); addUser();
    await app.as(user).put('/plan', { season: YEAR, planData: { 1: ['Michigan'] } });
    failWhen('t_planput', `BEFORE INSERT ON planned_picks WHEN NEW.team_name = 'Iowa' ${ABORT}`);
    const err = quiet();
    const res = await app.as(user).put('/plan', { season: YEAR, planData: { 1: ['Purdue'], 2: ['Iowa'] } });
    err.mock.restore();
    assert.equal(res.status, 500);
    assert.deepEqual(query('SELECT team_name FROM planned_picks WHERE user_id = $1', [user]).rows.map(r => r.team_name), ['Michigan']);
  });
});
