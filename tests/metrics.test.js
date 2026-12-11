import './helpers.js';
import { test, before, after, beforeEach, afterEach, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import axios from 'axios';
import { guardNetwork, query, addUser, addGame, addPick, resetWorld, YEAR, HOUR } from './helpers.js';
import { createApp } from '../src/app.js';
import { createMetricsApp } from '../src/metricsApp.js';
import { closeDb } from '../src/db/index.js';
import { recordJobFailure, recordJobSuccess, resetJobHealth } from '../src/services/healthState.js';
import { fetchWeek, fetchLiveScores } from '../src/services/espn.js';
import { httpRequests, httpDuration, espnRequests, espnDuration } from '../src/services/metricsRegistry.js';

let server;
let base;
let metricsServer;
let metricsBase;
let network;
let distDir;
let distServer;
let distBase;
const listen = app => new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
before(async () => {
  // Guard first: anything that reaches ESPN or another host during a scrape or
  // a probe is recorded and fails the suite in `after`.
  network = await guardNetwork();
  server = await listen(createApp());
  base = `http://127.0.0.1:${server.address().port}`;
  metricsServer = await listen(createMetricsApp());
  metricsBase = `http://127.0.0.1:${metricsServer.address().port}`;

  // A built-frontend-shaped dist, so the static and SPA routes exist.
  distDir = mkdtempSync(join(tmpdir(), 'b10survivor-dist-'));
  writeFileSync(join(distDir, 'index.html'), '<html><body>app</body></html>');
  writeFileSync(join(distDir, 'asset.js'), '// asset\n');
  distServer = await listen(createApp({ distPath: distDir }));
  distBase = `http://127.0.0.1:${distServer.address().port}`;
});

after(async () => {
  await new Promise(resolve => server.close(resolve));
  await new Promise(resolve => metricsServer.close(resolve));
  await new Promise(resolve => distServer.close(resolve));
  network.restore();
  assert.deepEqual(network.blocked, [], 'metrics collection must not make outbound requests');
  rmSync(distDir, { recursive: true, force: true });
});

beforeEach(() => {
  resetJobHealth();
  resetWorld();
  // Start each test from empty counters so the exact-value assertions hold.
  httpRequests.reset();
  httpDuration.reset();
  espnRequests.reset();
  espnDuration.reset();
});

afterEach(() => mock.restoreAll());

const scrape = async () => {
  const res = await fetch(`${metricsBase}/metrics`);
  return { status: res.status, type: res.headers.get('content-type'), text: await res.text() };
};

// fetch() rejects some non-standard method tokens, so a raw request is the only
// way to prove what an arbitrary method does to the labels.
const rawRequest = (port, method, path) => new Promise(resolve => {
  const req = http.request({ port, host: '127.0.0.1', method, path }, res => {
    res.resume();
    res.on('end', () => resolve(res.statusCode));
  });
  req.on('error', () => resolve(null));
  req.end();
});

test('/metrics serves Prometheus text with the database flag and process stats', async () => {
  const { status, type, text } = await scrape();
  assert.equal(status, 200);
  assert.match(type, /text\/plain|openmetrics/);
  assert.match(text, /^big10survivor_database_up 1$/m);
  assert.match(text, /^big10survivor_process_cpu_user_seconds_total /m);
});

test('/metrics is not served on the public app', async () => {
  const res = await fetch(`${base}/metrics`);
  assert.equal(res.status, 404);
  assert.doesNotMatch(await res.text(), /^# TYPE /m);
});

describe('job gauges use the task label', () => {
  // Prometheus renames an app-emitted `job` label to exported_job because the
  // scrape target already has one, so the app labels these `task`.
  test('a job that has not run yet exports no series', async () => {
    const { text } = await scrape();
    assert.doesNotMatch(text, /^big10survivor_job_last_run_ok\{/m);
  });

  test('last_run_ok follows the latest attempt for each job', async () => {
    recordJobFailure('scores');
    recordJobSuccess('picks');
    let { text } = await scrape();
    assert.match(text, /^big10survivor_job_last_run_ok\{task="scores"\} 0$/m);
    assert.match(text, /^big10survivor_job_last_run_ok\{task="picks"\} 1$/m);
    assert.match(text, /^big10survivor_job_last_error_timestamp_seconds\{task="scores"\} \d+/m);
    assert.match(text, /^big10survivor_job_last_success_timestamp_seconds\{task="picks"\} \d+/m);

    await new Promise(r => setTimeout(r, 5)); // ISO timestamps have ms resolution
    recordJobSuccess('scores');
    ({ text } = await scrape());
    assert.match(text, /^big10survivor_job_last_run_ok\{task="scores"\} 1$/m);
  });

  test('no job-labeled series leak through', async () => {
    recordJobSuccess('scores');
    const { text } = await scrape();
    assert.doesNotMatch(text, /job_last_success_timestamp_seconds\{job=/);
  });
});

describe('HTTP metrics', () => {
  test('health probes are not counted', async () => {
    for (const path of ['/healthz', '/readyz', '/api/health']) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, 200);
    }
    const { text } = await scrape();
    assert.doesNotMatch(text, /route="\/healthz"/);
    assert.doesNotMatch(text, /route="\/readyz"/);
    assert.doesNotMatch(text, /route="\/api\/health"/);
  });

  test('probe path variants are not counted either', async () => {
    for (const path of ['/healthz/', '/HEALTHZ', '/api/Health', '/readyz/']) {
      assert.equal((await fetch(`${base}${path}`)).status, 200);
    }
    const { text } = await scrape();
    assert.doesNotMatch(text, /route="\/(healthz|readyz|api\/health)"/);
  });

  test('a real route is labeled by its pattern, not the raw URL', async () => {
    const res = await fetch(`${base}/api/picks/123`, { method: 'DELETE' });
    assert.equal(res.status, 401); // requireAuth, no cookie
    const { text } = await scrape();
    assert.match(text, /^big10survivor_http_requests_total\{method="DELETE",route="\/api\/picks\/:pickId",status="401"\} 1$/m);
    assert.doesNotMatch(text, /route="\/api\/picks\/123"/);
  });

  test('unmatched API paths fold into a single unmatched label', async () => {
    const res = await fetch(`${base}/api/does-not-exist`);
    assert.equal(res.status, 404);
    const { text } = await scrape();
    assert.match(text, /^big10survivor_http_requests_total\{method="GET",route="unmatched",status="404"\} 1$/m);
  });

  test('a body the parser rejects is a 400 on unmatched, not on its route', async () => {
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad json',
    });
    assert.equal(res.status, 400);
    const { text } = await scrape();
    assert.match(text, /^big10survivor_http_requests_total\{method="POST",route="unmatched",status="400"\} 1$/m);
  });

  test('a file express.static serves is labeled static', async () => {
    const res = await fetch(`${distBase}/asset.js`);
    assert.equal(res.status, 200);
    const { text } = await scrape();
    assert.match(text, /^big10survivor_http_requests_total\{method="GET",route="static",status="200"\} 1$/m);
  });

  test('the SPA fallback is labeled spa, apart from unmatched', async () => {
    const res = await fetch(`${distBase}/some/spa/route`);
    assert.equal(res.status, 200);
    const { text } = await scrape();
    assert.match(text, /^big10survivor_http_requests_total\{method="GET",route="spa",status="200"\} 1$/m);
    assert.doesNotMatch(text, /route="unmatched"/);
  });

  test('the latency histogram observes request duration', async () => {
    const res = await fetch(`${base}/api/status`);
    assert.equal(res.status, 200);
    const { text } = await scrape();
    assert.match(text, /^big10survivor_http_request_duration_seconds_count\{method="GET",route="\/api\/status"\} 1$/m);
  });

  test('an unknown method is folded into OTHER, not the raw token', async () => {
    // Node's parser passes arbitrary method tokens through (PROPFIND, MKCOL, ...),
    // so the label must be allow-listed or a client can mint unbounded series.
    const code = await rawRequest(server.address().port, 'PROPFIND', '/api/picks');
    assert.equal(code, 404);
    const { text } = await scrape();
    assert.match(text, /^big10survivor_http_requests_total\{method="OTHER",route="unmatched",status="404"\} 1$/m);
    assert.doesNotMatch(text, /method="PROPFIND"/);
  });
});

describe('ESPN metrics', () => {
  const scoreboard = events => ({ data: { events } });

  test('a successful call records an ok request and a duration observation', async () => {
    mock.method(axios, 'get', async () => scoreboard([]));
    const { ok } = await fetchWeek(YEAR, 4, { retryDelayMs: 0 });
    assert.equal(ok, true);
    const { text } = await scrape();
    assert.match(text, /^big10survivor_espn_requests_total\{target="scoreboard",outcome="ok"\} 1$/m);
    assert.match(text, /^big10survivor_espn_request_duration_seconds_count\{target="scoreboard"\} 1$/m);
  });

  test('a failed call records an error outcome for every attempt', async () => {
    mock.method(axios, 'get', async () => { throw new Error('ESPN 500'); });
    const { ok } = await fetchWeek(YEAR, 4, { retryDelayMs: 0 });
    assert.equal(ok, false);
    const { text } = await scrape();
    // fetchWeek retries a transient error once: two real requests, both errors.
    assert.match(text, /^big10survivor_espn_requests_total\{target="scoreboard",outcome="error"\} 2$/m);
  });

  test('the latency timer stops before the retry backoff', async () => {
    let calls = 0;
    mock.method(axios, 'get', async () => {
      if (++calls === 1) throw new Error('ESPN 500');
      return scoreboard([]);
    });
    await fetchWeek(YEAR, 4, { retryDelayMs: 300 });
    const { values } = await espnDuration.get();
    const sum = values.find(v => v.metricName === 'big10survivor_espn_request_duration_seconds_sum').value;
    assert.ok(sum < 0.2, `two instant requests recorded ${sum}s: the backoff leaked into the timer`);
  });

  test('a 200 that is not a scoreboard counts as an error', async () => {
    mock.method(axios, 'get', async () => ({ data: { error: true } }));
    const { ok } = await fetchWeek(YEAR, 4, { retryDelayMs: 0 });
    assert.equal(ok, false);
    const { text } = await scrape();
    // Retried like a network error, so two attempts, neither ok.
    assert.match(text, /^big10survivor_espn_requests_total\{target="scoreboard",outcome="error"\} 2$/m);
    assert.doesNotMatch(text, /outcome="ok"/);
  });

  test('the live-score path the score job uses is counted too', async () => {
    const event = {
      id: '4017030',
      date: new Date(Date.now() + HOUR).toISOString(),
      status: { type: { state: 'pre', completed: false, name: 'STATUS_SCHEDULED' } },
      competitions: [{
        competitors: [
          { homeAway: 'home', team: { displayName: 'Ohio State Buckeyes', abbreviation: 'OSU' }, score: '0' },
          { homeAway: 'away', team: { displayName: 'Michigan Wolverines', abbreviation: 'MICH' }, score: '0' },
        ],
      }],
    };
    mock.method(axios, 'get', async () => scoreboard([event]));
    const scores = await fetchLiveScores(['4017030'], YEAR, { weeks: [4], retryDelayMs: 0 });
    assert.equal(scores.length, 1);
    const { text } = await scrape();
    assert.match(text, /^big10survivor_espn_requests_total\{target="scoreboard",outcome="ok"\} 1$/m);
  });
});

describe('pool and season gauges', () => {
  test('report registered users and alive vs eliminated players', async () => {
    const u1 = addUser();
    addUser();
    query('UPDATE season_entries SET is_eliminated = 1, eliminated_week = 3 WHERE user_id = $1', [u1]);
    const { text } = await scrape();
    assert.match(text, /^big10survivor_users_registered 2$/m);
    assert.match(text, /^big10survivor_players_alive 1$/m);
    assert.match(text, /^big10survivor_players_eliminated 1$/m);
    assert.match(text, new RegExp(`^big10survivor_current_season ${YEAR}$`, 'm'));
  });

  test('an empty pool reports zero users and zero players', async () => {
    const { text } = await scrape();
    assert.match(text, /^big10survivor_users_registered 0$/m);
    assert.match(text, /^big10survivor_players_alive 0$/m);
    assert.match(text, /^big10survivor_players_eliminated 0$/m);
  });

  test('the week comes from the games table and is absent until games are seeded', async () => {
    let { text } = await scrape();
    assert.doesNotMatch(text, /^big10survivor_current_week/m);
    assert.doesNotMatch(text, /^big10survivor_picks_current_week/m);
    assert.doesNotMatch(text, /^big10survivor_picks_missing_before_lock/m);

    addUser();
    addGame({ week: 4, home: 'Michigan', away: 'Ohio State', startsIn: 2 * HOUR });
    addGame({ week: 5, home: 'Penn State', away: 'Michigan State', startsIn: 26 * HOUR });
    ({ text } = await scrape());
    // The current week is the earliest week with an open game.
    assert.match(text, /^big10survivor_current_week 4$/m);
    assert.match(text, /^big10survivor_picks_current_week 0$/m);
  });

  test('picks made this week are counted', async () => {
    const u1 = addUser();
    const u2 = addUser();
    const g = addGame({ week: 4, home: 'Michigan', away: 'Ohio State', startsIn: 2 * HOUR });
    addPick(u1, g);
    addPick(u2, g);
    const { text } = await scrape();
    assert.match(text, /^big10survivor_picks_current_week 2$/m);
    assert.match(text, /^big10survivor_picks_missing_before_lock 0$/m);
  });

  test('missing picks count alive players with no pick while a game is un-kicked', async () => {
    const u1 = addUser();
    addUser();
    addUser();
    const g = addGame({ week: 4, home: 'Michigan', away: 'Ohio State', startsIn: 2 * HOUR });
    addPick(u1, g); // u1 has picked; the other two have not
    const { text } = await scrape();
    assert.match(text, /^big10survivor_picks_missing_before_lock 2$/m);
  });

  test('eliminated players are not counted as missing', async () => {
    addUser();
    const u2 = addUser();
    query('UPDATE season_entries SET is_eliminated = 1 WHERE user_id = $1', [u2]);
    addGame({ week: 4, home: 'Michigan', away: 'Ohio State', startsIn: 2 * HOUR });
    const { text } = await scrape();
    assert.match(text, /^big10survivor_picks_missing_before_lock 1$/m);
  });

  test('a player with a voided pick is not counted as missing', async () => {
    const u1 = addUser();
    const g = addGame({ week: 4, home: 'Michigan', away: 'Ohio State', startsIn: 2 * HOUR });
    // A cancelled game voided the pick: the app never eliminates these players
    // for missing the week, so the gauge must not count them either.
    query(
      'INSERT INTO voided_picks (user_id, game_id, season, week_number, picked_team) VALUES ($1, $2, $3, $4, $5)',
      [u1, g, YEAR, 4, 'home']
    );
    const { text } = await scrape();
    assert.match(text, /^big10survivor_picks_missing_before_lock 0$/m);
  });

  test('missing picks are absent once every game has kicked off', async () => {
    addUser();
    addUser();
    addGame({ week: 4, home: 'Michigan', away: 'Ohio State', startsIn: -2 * HOUR, status: 'in_progress' });
    const { text } = await scrape();
    assert.match(text, /^big10survivor_picks_current_week 0$/m);
    assert.doesNotMatch(text, /^big10survivor_picks_missing_before_lock/m);
  });

  test('missing picks are absent when no live game is left to pick', async () => {
    addUser();
    // A postponed game with a future time cannot be picked, so it does not hold the gauge open.
    addGame({ week: 4, home: 'Michigan', away: 'Ohio State', startsIn: 2 * HOUR, status: 'postponed' });
    const { text } = await scrape();
    assert.doesNotMatch(text, /^big10survivor_picks_missing_before_lock/m);
  });

  test('the season gauges are absent without a season row', async () => {
    query('DELETE FROM seasons');
    const { text } = await scrape();
    assert.doesNotMatch(text, /^big10survivor_current_season/m);
    assert.doesNotMatch(text, /^big10survivor_current_week/m);
    assert.doesNotMatch(text, /^big10survivor_players_alive/m);
    assert.match(text, /^big10survivor_users_registered 0$/m);
  });
});

// Last: it closes the database.
test('database_up drops to 0 when SQLite is gone, and the scrape still answers', async () => {
  closeDb();
  const { status, text } = await scrape();
  assert.equal(status, 200);
  assert.match(text, /^big10survivor_database_up 0$/m);
  // A failed read leaves the gauge absent instead of failing the scrape.
  assert.doesNotMatch(text, /^big10survivor_users_registered/m);
});