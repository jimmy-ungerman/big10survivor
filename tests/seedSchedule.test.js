import { resetWorld, addUser, addGame, addPick, startApp, query, YEAR, HOUR } from './helpers.js';
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { seedSchedule } from '../src/services/schedule.js';
import { createGamesRouter } from '../src/routes/games.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const event = (id, over = {}) => ({
  espnId: id, homeTeam: 'Michigan Wolverines', awayTeam: 'Purdue Boilermakers', homeAbbr: 'MICH', awayAbbr: 'PUR',
  homeRank: null, awayRank: null, commenceTime: new Date(Date.now() + 5 * HOUR).toISOString(),
  status: 'scheduled', homeScore: null, awayScore: null, ...over,
});
// A fake ESPN client that counts calls and answers after a short delay.
function fakeEspn(schedule) {
  const fake = async () => { fake.calls++; await sleep(20); return { season: YEAR, schedule: typeof schedule === 'function' ? schedule() : schedule }; };
  fake.calls = 0;
  return fake;
}
const gameCount = () => query('SELECT COUNT(*) AS n FROM games').rows[0].n;

describe('seedSchedule', () => {
  beforeEach(resetWorld);

  test('inserts games, and re-running updates them in place', async () => {
    await seedSchedule(YEAR, { fetchSchedule: fakeEspn({ 1: [event('e1'), event('e2')] }) });
    assert.equal(gameCount(), 2);
    await seedSchedule(YEAR, { fetchSchedule: fakeEspn({ 1: [event('e1', { homeRank: 3 }), event('e2')] }) });
    assert.equal(gameCount(), 2);
    assert.equal(query("SELECT home_rank FROM games WHERE espn_id = 'e1'").rows[0].home_rank, 3);
  });

  test('keeps a game\'s id (and so the picks on it) when it is refreshed', async () => {
    const user = addUser(); addUser();
    await seedSchedule(YEAR, { fetchSchedule: fakeEspn({ 1: [event('e1')] }) });
    const id = query("SELECT id FROM games WHERE espn_id = 'e1'").rows[0].id;
    addPick(user, id);
    await seedSchedule(YEAR, { fetchSchedule: fakeEspn({ 1: [event('e1', { status: 'in_progress', homeScore: 7, awayScore: 0 })] }) });
    assert.equal(query("SELECT id FROM games WHERE espn_id = 'e1'").rows[0].id, id);
    assert.equal(query('SELECT COUNT(*) AS n FROM picks WHERE game_id = $1', [id]).rows[0].n, 1);
  });

  test('a game moved to another week is updated, not duplicated', async () => {
    await seedSchedule(YEAR, { fetchSchedule: fakeEspn({ 1: [event('e1')] }) });
    await seedSchedule(YEAR, { fetchSchedule: fakeEspn({ 2: [event('e1')] }) });
    assert.equal(gameCount(), 1);
    assert.equal(query("SELECT week_number FROM games WHERE espn_id = 'e1'").rows[0].week_number, 2);
  });

  test('simultaneous seeds of a season share one ESPN fetch', async () => {
    const espn = fakeEspn({ 1: [event('e1'), event('e2')] });
    const counts = await Promise.all([1, 2, 3, 4].map(() => seedSchedule(YEAR, { fetchSchedule: espn })));
    assert.equal(espn.calls, 1);
    assert.deepEqual(counts, [2, 2, 2, 2]);
    assert.equal(gameCount(), 2);
  });

  test('a later seed, after the first finished, fetches again', async () => {
    const espn = fakeEspn({ 1: [event('e1')] });
    await seedSchedule(YEAR, { fetchSchedule: espn });
    await seedSchedule(YEAR, { fetchSchedule: espn });
    assert.equal(espn.calls, 2);
  });

  test('a failed seed does not wedge later ones', async () => {
    const broken = async () => { throw new Error('boom'); };
    await assert.rejects(seedSchedule(YEAR, { fetchSchedule: broken }), /boom/);
    const espn = fakeEspn({ 1: [event('e1')] });
    assert.equal(await seedSchedule(YEAR, { fetchSchedule: espn }), 1);
  });
});

describe('GET /games on an unseeded season', () => {
  let app, seeds;
  const start = async (seed, extra = {}) => { app = await startApp({ '/games': createGamesRouter({ seed, ...extra }) }); };
  after(() => app?.close());
  beforeEach(async () => { resetWorld(); await app?.close(); app = null; });

  test('a burst of requests triggers one seed, not one each', async () => {
    seeds = 0;
    await start(async () => { seeds++; await sleep(20); });
    const results = await Promise.all(Array.from({ length: 8 }, () => app.anon.get('/games')));
    assert.equal(results.every(r => r.status === 200), true);
    assert.equal(seeds, 1);
  });

  test('when ESPN returns nothing, later requests are throttled rather than refetching', async () => {
    seeds = 0;
    await start(async () => { seeds++; }); // "succeeds" but adds no games
    await app.anon.get('/games');
    await app.anon.get('/games/schedule');
    await app.anon.get('/games');
    assert.equal(seeds, 1);
  });

  test('a seeded season is never re-seeded on request', async () => {
    seeds = 0;
    addGame({ home: 'Michigan', away: 'Purdue' });
    await start(async () => { seeds++; });
    await app.anon.get('/games');
    await app.anon.get('/games/schedule');
    assert.equal(seeds, 0);
  });

  test('requests arriving mid-seed wait for it and see the games it adds', async () => {
    seeds = 0;
    let release;
    const gate = new Promise(r => { release = r; });
    await start(async () => { seeds++; await gate; addGame({ home: 'Michigan', away: 'Purdue' }); });
    const pending = [app.anon.get('/games'), app.anon.get('/games/schedule'), app.anon.get('/games')];
    await sleep(30); // all three are now in flight, behind the one seed
    release();
    const [current, schedule, again] = await Promise.all(pending);
    assert.equal(seeds, 1);
    assert.equal(current.body.games.length, 1);
    assert.equal(Object.keys(schedule.body.schedule).length, 1);
    assert.equal(again.body.games.length, 1);
  });

  test('after a failed seed there is no immediate retry, then it recovers once the cooldown passes', async () => {
    seeds = 0;
    let clock = 1_000_000, failing = true;
    await start(async () => {
      seeds++;
      if (failing) throw new Error('db down');
      addGame({ home: 'Michigan', away: 'Purdue' });
    }, { now: () => clock });

    assert.equal((await app.anon.get('/games')).status, 500);
    assert.equal(seeds, 1);

    const soon = await app.anon.get('/games'); // inside the cooldown: no new attempt
    assert.equal(soon.status, 200);
    assert.deepEqual(soon.body.games, []);
    assert.equal(seeds, 1);

    failing = false;
    clock += 61 * 1000;
    const recovered = await app.anon.get('/games');
    assert.equal(seeds, 2);
    assert.equal(recovered.body.games.length, 1);
  });
});

describe('POST /games/refresh', () => {
  let app, seeds;
  before(async () => { app = await startApp({ '/games': createGamesRouter({ seed: async () => { seeds++; return 7; } }) }); });
  after(() => app.close());
  beforeEach(() => { resetWorld(); seeds = 0; });

  test('an admin can force a re-seed', async () => {
    const admin = addUser({ admin: true });
    const res = await app.as(admin, { admin: true }).post('/games/refresh');
    assert.equal(res.status, 200);
    assert.equal(res.body.upserted, 7);
    assert.equal(seeds, 1);
  });
  test('a regular player cannot', async () => {
    const res = await app.as(addUser()).post('/games/refresh');
    assert.equal(res.status, 403);
    assert.equal(seeds, 0);
  });
});
