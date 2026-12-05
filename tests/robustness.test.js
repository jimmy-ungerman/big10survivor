import { resetWorld, addUser, addGame, finishGame, startApp, query, YEAR, HOUR } from './helpers.js';
import { test, describe, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { notFound, errorHandler } from '../src/middleware/errors.js';
import { createApp } from '../src/app.js';
import { createShutdown } from '../src/lifecycle.js';
import { updateScores } from '../src/jobs/scoreUpdater.js';
import { fetchWeek, getFullSchedule, fetchLiveScores } from '../src/services/espn.js';
import { seedSchedule, seedIdle, IncompleteScheduleError } from '../src/services/schedule.js';
import { createAdminRouter } from '../src/routes/admin.js';

const quiet = () => mock.method(console, 'error', () => {});
const sleep = ms => new Promise(r => setTimeout(r, ms));

describe('error handling', () => {
  let app;
  before(async () => {
    const bare = express();
    bare.get('/boom', () => { throw new Error('secret database detail'); });
    bare.get('/teapot', () => { const e = new Error('short and stout'); e.status = 418; throw e; });
    bare.get('/private', () => { const e = new Error("ENOENT: no such file '/app/dist/index.html'"); e.status = 404; e.expose = false; throw e; });
    bare.use('/api', notFound);
    bare.use(errorHandler);
    app = await new Promise(r => { const s = bare.listen(0, () => r(s)); });
  });
  after(() => new Promise(r => app.close(r)));
  const get = path => fetch(`http://127.0.0.1:${app.address().port}${path}`).then(async res => ({ res, body: await res.json() }));

  test('an unexpected error is a JSON 500 that does not leak its message', async () => {
    const log = quiet();
    const { res, body } = await get('/boom');
    assert.equal(res.status, 500);
    assert.match(res.headers.get('content-type'), /json/);
    assert.deepEqual(body, { error: 'Internal server error' });
    assert.equal(log.mock.calls.length, 1); // but it is logged
    log.mock.restore();
  });

  test('an error with a client status keeps it and its message', async () => {
    const { res, body } = await get('/teapot');
    assert.equal(res.status, 418);
    assert.equal(body.error, 'short and stout');
  });

  test('a client error marked private does not leak its message (e.g. a file path)', async () => {
    const { res, body } = await get('/private');
    assert.equal(res.status, 404);
    assert.deepEqual(body, { error: 'Not Found' });
  });

  test('an unknown /api path is a JSON 404', async () => {
    const { res, body } = await get('/api/nope');
    assert.equal(res.status, 404);
    assert.deepEqual(body, { error: 'Not found' });
  });
});

describe('the real app', () => {
  let server, base, withSpa, spaBase;
  const listen = app => new Promise(r => { const s = app.listen(0, () => r(s)); });
  before(async () => {
    server = await listen(createApp());
    base = `http://127.0.0.1:${server.address().port}`;
    const dist = mkdtempSync(join(tmpdir(), 'b10-dist-'));
    writeFileSync(join(dist, 'index.html'), '<html><body>the single page app</body></html>');
    withSpa = await listen(createApp({ distPath: dist }));
    spaBase = `http://127.0.0.1:${withSpa.address().port}`;
  });
  after(() => Promise.all([new Promise(r => server.close(r)), new Promise(r => withSpa.close(r))]));

  test('malformed JSON in a request body is a JSON 400, not an HTML error page', async () => {
    const res = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"username": ' });
    assert.equal(res.status, 400);
    assert.match(res.headers.get('content-type'), /json/);
  });
  test('health check and unknown API paths', async () => {
    assert.equal((await fetch(`${base}/api/health`)).status, 200);
    const missing = await fetch(`${base}/api/does-not-exist`);
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: 'Not found' });
  });

  test('with the frontend served, deep links get the app but unknown API paths still get a JSON 404', async () => {
    const deep = await fetch(`${spaBase}/standings/2027`);
    assert.equal(deep.status, 200);
    assert.match(await deep.text(), /single page app/);

    const missing = await fetch(`${spaBase}/api/does-not-exist`);
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: 'Not found' }); // not the SPA shell
    assert.equal((await fetch(`${spaBase}/api/health`)).status, 200);
  });
});

describe('graceful shutdown', () => {
  const harness = (overrides = {}) => {
    const events = [];
    const deps = {
      server: { close: cb => { events.push('server.close'); cb(); }, closeIdleConnections: () => events.push('idle') },
      stopJobs: async () => { events.push('jobs'); },
      closeDb: () => events.push('db'),
      exit: code => events.push(`exit:${code}`),
      log: { log() {}, error() {} },
      timeoutMs: 50,
      ...overrides,
    };
    return { events, shutdown: createShutdown(deps) };
  };

  test('stops taking connections, stops jobs, closes the database, then exits cleanly, in that order', async () => {
    const { events, shutdown } = harness();
    await shutdown('SIGTERM');
    assert.deepEqual(events.filter(e => e !== 'idle'), ['server.close', 'jobs', 'db', 'exit:0']);
  });

  test('a second signal does not run it again', async () => {
    const { events, shutdown } = harness();
    await Promise.all([shutdown('SIGTERM'), shutdown('SIGINT')]);
    assert.equal(events.filter(e => e === 'db').length, 1);
    assert.equal(events.filter(e => e.startsWith('exit')).length, 1);
  });

  test('a stuck connection cannot block shutdown forever: it force-exits, still closing the database', async () => {
    const { events, shutdown } = harness({ server: { close: () => events0.push('never calls back'), closeIdleConnections() {} }, timeoutMs: 20 });
    const events0 = [];
    // exit() is what ends the wait, as it would end the real process
    const p = shutdown('SIGTERM');
    await sleep(60);
    assert.ok(events.includes('db'));
    assert.ok(events.includes('exit:1'));
    void p;
  });

  test('a failure while shutting down still closes what it can and exits non-zero', async () => {
    const { events, shutdown } = harness({ stopJobs: async () => { throw new Error('boom'); } });
    await shutdown('SIGTERM');
    assert.ok(events.includes('db'));
    assert.deepEqual(events.filter(e => e.startsWith('exit')), ['exit:1']);
  });

  test('cron jobs are stopped while requests are still draining, and the database waits for both', async () => {
    let finishRequests;
    const { events, shutdown } = harness({ server: { close: cb => { events0.push('server.close'); finishRequests = cb; }, closeIdleConnections() {} } });
    const events0 = events;
    const done = shutdown('SIGTERM');
    await sleep(10);
    assert.ok(events.includes('jobs'), 'jobs were stopped before the last request finished');
    assert.ok(!events.includes('db'), 'the database stays open while a request is still running');
    finishRequests();
    await done;
    assert.deepEqual(events.filter(e => e !== 'idle'), ['server.close', 'jobs', 'db', 'exit:0']);
  });

  test('a fatal error during a signal-initiated drain still makes the exit code non-zero', async () => {
    let finishRequests;
    const { events, shutdown } = harness({ server: { close: cb => { finishRequests = cb; }, closeIdleConnections() {} } });
    const first = shutdown('SIGTERM');
    const second = shutdown('uncaughtException', 1);
    assert.equal(first, second);                  // same shutdown, not a second one
    finishRequests();
    await first;
    assert.deepEqual(events.filter(e => e.startsWith('exit')), ['exit:1']);
    assert.equal(events.filter(e => e === 'db').length, 1);
  });

  test('the default watchdog fires before Docker\'s 10-second SIGKILL', () => {
    const real = globalThis.setTimeout;
    let scheduled;
    globalThis.setTimeout = (fn, ms) => { scheduled = ms; return { unref() {} }; };
    try {
      createShutdown({ server: { close() {}, closeIdleConnections() {} }, stopJobs: async () => {}, closeDb() {}, exit() {}, log: { log() {}, error() {} } })('SIGTERM');
    } finally { globalThis.setTimeout = real; }
    assert.ok(scheduled < 10_000, `watchdog is ${scheduled}ms`);
  });

  test('a fatal error exits non-zero after cleaning up', async () => {
    const { events, shutdown } = harness();
    await shutdown('uncaughtException', 1);
    assert.deepEqual(events.filter(e => e.startsWith('exit')), ['exit:1']);
    assert.ok(events.includes('db'));
  });
});

describe('score updater overlap', () => {
  beforeEach(resetWorld);

  test('a tick that fires while the previous run is still going does not start a second one', async () => {
    addUser(); addUser();
    addGame({ week: 1, home: 'Michigan', away: 'Purdue', startsIn: -HOUR, status: 'in_progress' });
    let calls = 0, release;
    const gate = new Promise(r => { release = r; });
    const fetchScores = async () => { calls++; await gate; return []; };
    const first = updateScores({ fetchScores });
    const second = updateScores({ fetchScores }); // the next 5-minute tick, ESPN still slow
    release();
    await Promise.all([first, second]);
    assert.equal(calls, 1);
    await updateScores({ fetchScores: async () => { calls++; return []; } }); // and the next one after it finishes runs
    assert.equal(calls, 2);
  });
});

describe('ESPN client', () => {
  const ok = events => ({ data: { events } });
  const failing = (status) => Object.assign(new Error(status ? `HTTP ${status}` : 'socket hang up'), status ? { response: { status } } : {});
  const http = (...answers) => { const fn = async () => { fn.calls++; const a = answers[Math.min(fn.calls - 1, answers.length - 1)]; if (a instanceof Error) throw a; return a; }; fn.calls = 0; return fn; };

  test('returns the events on success', async () => {
    const h = http(ok([{ id: '1' }]));
    assert.deepEqual(await fetchWeek(2027, 1, { http: h, retryDelayMs: 0 }), { events: [{ id: '1' }], ok: true });
  });

  test('retries once after a network error, a 429 or a 5xx', async () => {
    for (const err of [failing(), failing(429), failing(503)]) {
      const h = http(err, ok([{ id: '1' }]));
      const r = await fetchWeek(2027, 1, { http: h, retryDelayMs: 0 });
      assert.equal(r.ok, true);
      assert.equal(h.calls, 2);
    }
  });

  test('does not retry a 404, and reports the failure with a warning', async () => {
    const warn = mock.method(console, 'warn', () => {});
    const h = http(failing(404));
    const r = await fetchWeek(2027, 4, { http: h, retryDelayMs: 0 });
    assert.deepEqual(r, { events: [], ok: false, status: 404, kind: 'http' });
    assert.equal(h.calls, 1);
    assert.match(String(warn.mock.calls[0].arguments[0]), /week 4/);
    warn.mock.restore();
  });

  test('gives up after the retry and says so', async () => {
    const warn = mock.method(console, 'warn', () => {});
    const h = http(failing(503));
    const r = await fetchWeek(2027, 2, { http: h, retryDelayMs: 0 });
    assert.equal(r.ok, false);
    assert.equal(h.calls, 2);
    assert.equal(warn.mock.calls.length, 1);
    warn.mock.restore();
  });

  test('the live-score poll gives up at the first failed week instead of waiting out fifteen', async () => {
    const warn = mock.method(console, 'warn', () => {});
    const h = http(failing(503));
    assert.deepEqual(await fetchLiveScores(['1'], 2027, { http: h, retryDelayMs: 0 }), []);
    assert.equal(h.calls, 2); // week 1 and its single retry, nothing for weeks 2-15
    assert.equal(warn.mock.calls.length, 1);
    warn.mock.restore();
  });

  test('the live-score poll still walks the weeks until it has found every game', async () => {
    const event = id => ({ id, date: '2030-09-01T16:00Z', status: { type: { state: 'in' } }, competitions: [{ competitors: [
      { homeAway: 'home', score: '7', team: { displayName: 'Michigan Wolverines', abbreviation: 'M' } },
      { homeAway: 'away', score: '3', team: { displayName: 'Purdue Boilermakers', abbreviation: 'P' } }] }] });
    const h = async url => ok(/week=2&/.test(url) ? [event('A')] : /week=3&/.test(url) ? [event('B')] : []);
    const found = await fetchLiveScores(['A', 'B'], 2027, { http: h, retryDelayMs: 0 });
    assert.deepEqual(found.map(g => g.espnId).sort(), ['A', 'B']);
  });

  test('a 200 that is not a scoreboard is a failure, not an empty week', async () => {
    const warn = mock.method(console, 'warn', () => {});
    for (const body of [{ error: 'rate limited' }, '<html>maintenance</html>', null, {}]) {
      const h = http({ data: body });
      const r = await fetchWeek(2027, 2, { http: h, retryDelayMs: 0 });
      assert.equal(r.ok, false, JSON.stringify(body));
    }
    warn.mock.restore();
  });

  test('fetchWeek keeps the invalid-body failure kind after the retry, and tells it apart from other failures', async () => {
    const warn = mock.method(console, 'warn', () => {});
    const invalid = await fetchWeek(2027, 1, { http: http({ data: {} }), retryDelayMs: 0 });
    assert.deepEqual(invalid, { events: [], ok: false, status: undefined, kind: 'invalid-body' });
    assert.equal((await fetchWeek(2027, 1, { http: http(failing(503)), retryDelayMs: 0 })).kind, 'http');
    assert.equal((await fetchWeek(2027, 1, { http: http(failing()), retryDelayMs: 0 })).kind, 'network');
    // A bad body that recovers on the retry is just a success.
    assert.equal((await fetchWeek(2027, 1, { http: http({ data: {} }, ok([])), retryDelayMs: 0 })).ok, true);
    warn.mock.restore();
  });

  test('a week that keeps returning 200 without events does not stop the live-score poll, and is still a failed week for the schedule', async () => {
    const warn = mock.method(console, 'warn', () => {});
    const event = id => ({ id, date: '2030-09-01T16:00Z', status: { type: { state: 'in' } }, competitions: [{ competitors: [
      { homeAway: 'home', score: '14', team: { displayName: 'Michigan Wolverines', abbreviation: 'M' } },
      { homeAway: 'away', score: '3', team: { displayName: 'Purdue Boilermakers', abbreviation: 'P' } }] }] });
    // Week 1 always answers 200 with a body that has no events array; week 2 has the game.
    const h = async url => /week=1&/.test(url) ? { data: { message: 'try again later' } } : ok(/week=2&/.test(url) ? [event('A')] : []);

    const found = await fetchLiveScores(['A'], 2027, { http: h, retryDelayMs: 0 });
    assert.deepEqual(found.map(g => [g.espnId, g.homeScore]), [['A', 14]]);

    const schedule = await getFullSchedule(2027, 3, { http: h, retryDelayMs: 0 });
    assert.deepEqual(schedule.failedWeeks, [1]);
    assert.deepEqual(Object.keys(schedule.schedule), ['2']);
    warn.mock.restore();
  });

  test('an empty events array is a valid week with no games', async () => {
    assert.deepEqual(await fetchWeek(2027, 15, { http: http(ok([])), retryDelayMs: 0 }), { events: [], ok: true });
  });

  test('the live-score poll skips a week that 404s and still finds games in later weeks', async () => {
    const warn = mock.method(console, 'warn', () => {});
    const event = id => ({ id, date: '2030-09-01T16:00Z', status: { type: { state: 'in' } }, competitions: [{ competitors: [
      { homeAway: 'home', score: '7', team: { displayName: 'Michigan Wolverines', abbreviation: 'M' } },
      { homeAway: 'away', score: '3', team: { displayName: 'Purdue Boilermakers', abbreviation: 'P' } }] }] });
    const h = async url => { if (/week=1&/.test(url)) throw failing(404); return ok(/week=2&/.test(url) ? [event('A')] : []); };
    const found = await fetchLiveScores(['A'], 2027, { http: h, retryDelayMs: 0 });
    assert.deepEqual(found.map(g => g.espnId), ['A']);
    warn.mock.restore();
  });

  test('getFullSchedule names the weeks that failed to load', async () => {
    const warn = mock.method(console, 'warn', () => {});
    const game = { id: 'g', date: '2030-09-01T16:00Z', status: { type: { state: 'pre' } }, competitions: [{ competitors: [
      { homeAway: 'home', team: { displayName: 'Michigan Wolverines', abbreviation: 'M' } },
      { homeAway: 'away', team: { displayName: 'Purdue Boilermakers', abbreviation: 'P' } }] }] };
    const h = async url => { if (/week=3&/.test(url)) throw failing(404); return ok(/week=1&/.test(url) ? [game] : []); };
    const r = await getFullSchedule(2027, 4, { http: h, retryDelayMs: 0 });
    assert.deepEqual(r.failedWeeks, [3]);
    assert.deepEqual(Object.keys(r.schedule), ['1']);
    warn.mock.restore();
  });
});

describe('seeding with a partial ESPN schedule', () => {
  beforeEach(resetWorld);
  const partial = async () => ({ season: YEAR, failedWeeks: [5], schedule: { 1: [{
    espnId: 'p1', homeTeam: 'Michigan Wolverines', awayTeam: 'Purdue Boilermakers', homeAbbr: 'M', awayAbbr: 'P',
    homeRank: null, awayRank: null, commenceTime: new Date(Date.now() + 5 * HOUR).toISOString(), status: 'scheduled', homeScore: null, awayScore: null }] } });

  test('by default it keeps what it got and warns', async () => {
    const warn = mock.method(console, 'warn', () => {});
    assert.equal(await seedSchedule(YEAR, { fetchSchedule: partial }), 1);
    assert.ok(warn.mock.calls.some(c => /week/i.test(String(c.arguments[0])) && /5/.test(String(c.arguments[0]))));
    warn.mock.restore();
  });

  test('ESPN being unreachable for every week fails the seed instead of reporting success', async () => {
    const outage = async () => ({ season: YEAR, schedule: {}, failedWeeks: Array.from({ length: 13 }, (_, i) => i + 1) });
    await assert.rejects(seedSchedule(YEAR, { fetchSchedule: outage }), /could not be reached/i);
  });

  test('a season with no games (ESPN answered, nothing scheduled yet) is not an outage', async () => {
    const empty = async () => ({ season: YEAR, schedule: {}, failedWeeks: [] });
    assert.equal(await seedSchedule(YEAR, { fetchSchedule: empty }), 0);
  });

  test('seedIdle waits for a seed that is still running, and never throws', async () => {
    let release;
    const gate = new Promise(r => { release = r; });
    const slow = async () => { await gate; return { season: YEAR, schedule: {}, failedWeeks: [] }; };
    const run = seedSchedule(YEAR, { fetchSchedule: slow });
    let idle = false;
    const waiting = seedIdle().then(() => { idle = true; });
    await sleep(10);
    assert.equal(idle, false);
    release();
    await run;
    await waiting;
    assert.equal(idle, true);

    const broken = async () => { throw new Error('boom'); };
    const failing = seedSchedule(YEAR, { fetchSchedule: broken }).catch(() => {});
    await seedIdle();
    await failing;
  });

  test('strict mode refuses an incomplete schedule', async () => {
    const warn = mock.method(console, 'warn', () => {});
    await assert.rejects(seedSchedule(YEAR, { fetchSchedule: partial, strict: true }), err => err instanceof IncompleteScheduleError && /week.*5/i.test(err.message));
    assert.equal(query('SELECT COUNT(*) AS n FROM games WHERE season = $1', [YEAR]).rows[0].n, 0); // nothing half-written
    warn.mock.restore();
  });
});

describe('opening the next season', () => {
  let app, admin, seedCalls;
  const seedWith = (impl) => async (year, opts) => { seedCalls.push(opts); return impl(year); };
  const finishSeason = () => { for (let w = 1; w <= 13; w++) finishGame(addGame({ week: w, home: 'Michigan', away: 'Akron Zips' }), 20, 10); };
  const open = (router) => startApp({ '/admin': router });

  beforeEach(() => { resetWorld(); seedCalls = []; admin = addUser({ admin: true }); addUser(); finishSeason(); });
  after(() => app?.close());

  test('a schedule that could not be fully loaded is a 502, and no season is created', async () => {
    app = await open(createAdminRouter({ seed: seedWith(async () => { throw new IncompleteScheduleError('ESPN failed to load week 5'); }) }));
    const log = quiet();
    const res = await app.as(admin, { admin: true }).post('/admin/seasons', { entryFee: 25 });
    log.mock.restore();
    assert.equal(res.status, 502);
    assert.equal(query('SELECT COUNT(*) AS n FROM seasons').rows[0].n, 1);
    assert.equal(seedCalls[0]?.strict, true);
    await app.close(); app = null;
  });

  test('an internal error is not echoed to the client, but a named incomplete schedule is', async () => {
    const log = quiet();
    const post = async (error) => {
      const router = createAdminRouter({ seed: seedWith(async () => { throw error; }) });
      const server = await open(router);
      try { return await server.as(admin, { admin: true }).post('/admin/seasons', { entryFee: 25 }); }
      finally { await server.close(); } // always, or a failed assertion leaves a server holding the process open
    };
    try {
      const leaky = await post(new Error('SQLITE_CONSTRAINT: UNIQUE failed: games.espn_id'));
      assert.equal(leaky.status, 502);
      assert.doesNotMatch(leaky.body.error, /SQLITE|espn_id/);

      const named = await post(new IncompleteScheduleError('ESPN failed to load week 5 of the 2028 schedule'));
      assert.equal(named.status, 502);
      assert.match(named.body.error, /week 5/);
    } finally {
      log.mock.restore();
    }
  });

  test('a complete schedule opens the season', async () => {
    const seed = seedWith(async (year) => {
      query(`INSERT INTO games (espn_id, home_team, away_team, home_abbr, away_abbr, week_number, season, commence_time, status)
             VALUES ('n1', 'Michigan Wolverines', 'Purdue Boilermakers', 'M', 'P', 1, $1, $2, 'scheduled')`,
        [year, new Date(Date.now() + 40 * 24 * HOUR).toISOString()]);
    });
    app = await open(createAdminRouter({ seed }));
    const res = await app.as(admin, { admin: true }).post('/admin/seasons', { entryFee: 30 });
    assert.equal(res.status, 200);
    assert.equal(res.body.season.year, YEAR + 1);
    await app.close(); app = null;
  });
});
