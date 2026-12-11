import './helpers.js';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createApp } from '../src/app.js';
import { closeDb } from '../src/db/index.js';
import { recordJobFailure, recordJobSuccess, resetJobHealth } from '../src/services/healthState.js';
import { seedSchedule, currentSeason } from '../src/services/schedule.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

let server;
let base;
before(async () => {
  server = await new Promise(resolve => { const s = createApp().listen(0, () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise(resolve => server.close(resolve)));
beforeEach(() => resetJobHealth());

const get = async path => {
  const res = await fetch(base + path);
  return { status: res.status, body: await res.json() };
};

test('liveness and readiness answer without logging in', async () => {
  assert.deepEqual(await get('/healthz'), { status: 200, body: { status: 'ok' } });
  assert.deepEqual(await get('/readyz'), { status: 200, body: { status: 'ok' } });
});

test('the image HEALTHCHECK path still works', async () => {
  const { status, body } = await get('/api/health');
  assert.equal(status, 200);
  assert.equal(body.ok, true);
});

test('status reports the package version, uptime and idle jobs', async () => {
  const { status, body } = await get('/api/status');
  assert.equal(status, 200);
  assert.equal(body.status, 'ok');
  assert.equal(body.version, pkg.version);
  assert.ok(Number.isInteger(body.uptimeSeconds));
  assert.deepEqual(body.checks.database, { ok: true });
  assert.deepEqual(Object.keys(body.checks.jobs).sort(), ['picks', 'scores', 'seeding']);
});

test('a job whose latest run failed is degraded, and a later success clears it', async () => {
  recordJobFailure('scores');
  let res = await get('/api/status');
  assert.equal(res.status, 200, 'degraded must not take the pod out of service');
  assert.equal(res.body.status, 'degraded');
  assert.ok(res.body.checks.jobs.scores.lastErrorAt);

  await new Promise(r => setTimeout(r, 5)); // ISO timestamps have ms resolution
  recordJobSuccess('scores');
  res = await get('/api/status');
  assert.equal(res.body.status, 'ok');
});

test('the schedule seeder records its own success and failure', async () => {
  const season = currentSeason();
  await assert.rejects(seedSchedule(season, { fetchSchedule: async () => { throw new Error('espn down'); } }), /espn down/);
  let { body } = await get('/api/status');
  assert.equal(body.status, 'degraded');
  assert.ok(body.checks.jobs.seeding.lastErrorAt);
  assert.equal(JSON.stringify(body).includes('espn down'), false, 'error text stays in the logs');

  await new Promise(r => setTimeout(r, 5));
  await seedSchedule(season, { fetchSchedule: async () => ({ schedule: {}, failedWeeks: [] }) });
  ({ body } = await get('/api/status'));
  assert.equal(body.status, 'ok');
  assert.ok(body.checks.jobs.seeding.lastSuccessAt);
});

test('seeding a season other than the current one does not touch the seeding job health', async () => {
  const other = currentSeason() + 1;
  await assert.rejects(seedSchedule(other, { fetchSchedule: async () => { throw new Error('boom'); } }), /boom/);
  await seedSchedule(other, { fetchSchedule: async () => ({ schedule: {}, failedWeeks: [] }) });
  const { body } = await get('/api/status');
  assert.equal(body.status, 'ok');
  assert.deepEqual(body.checks.jobs.seeding, { lastSuccessAt: null, lastErrorAt: null });
});

test('unknown API paths are still a 404, not swallowed by the health routes', async () => {
  const res = await fetch(`${base}/api/nope`);
  assert.equal(res.status, 404);
});

// Last: it closes the database.
test('readiness and status fail with 503 when the database is gone', async () => {
  closeDb();
  assert.deepEqual(await get('/readyz'), { status: 503, body: { status: 'down' } });
  const { status, body } = await get('/api/status');
  assert.equal(status, 503);
  assert.equal(body.status, 'down');
  assert.deepEqual(body.checks.database, { ok: false });
  assert.equal((await get('/healthz')).status, 200, 'liveness must not depend on the database');
});
