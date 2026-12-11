import './helpers.js';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { createMetricsApp } from '../src/metricsApp.js';
import { closeDb } from '../src/db/index.js';
import { recordJobFailure, recordJobSuccess, resetJobHealth } from '../src/services/healthState.js';

let server;
let base;
let metricsServer;
let metricsBase;
const listen = app => new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
before(async () => {
  server = await listen(createApp());
  base = `http://127.0.0.1:${server.address().port}`;
  metricsServer = await listen(createMetricsApp());
  metricsBase = `http://127.0.0.1:${metricsServer.address().port}`;
});
after(async () => {
  await new Promise(resolve => server.close(resolve));
  await new Promise(resolve => metricsServer.close(resolve));
});
beforeEach(() => resetJobHealth());

const scrape = async () => {
  const res = await fetch(`${metricsBase}/metrics`);
  return { status: res.status, type: res.headers.get('content-type'), text: await res.text() };
};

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

test('a job that has not run yet exports no series', async () => {
  const { text } = await scrape();
  assert.doesNotMatch(text, /^big10survivor_job_last_run_ok\{/m);
});

test('last_run_ok follows the latest attempt for each job', async () => {
  recordJobFailure('scores');
  recordJobSuccess('picks');
  let { text } = await scrape();
  assert.match(text, /^big10survivor_job_last_run_ok\{job="scores"\} 0$/m);
  assert.match(text, /^big10survivor_job_last_run_ok\{job="picks"\} 1$/m);
  assert.match(text, /^big10survivor_job_last_error_timestamp_seconds\{job="scores"\} \d+/m);
  assert.match(text, /^big10survivor_job_last_success_timestamp_seconds\{job="picks"\} \d+/m);

  await new Promise(r => setTimeout(r, 5)); // ISO timestamps have ms resolution
  recordJobSuccess('scores');
  ({ text } = await scrape());
  assert.match(text, /^big10survivor_job_last_run_ok\{job="scores"\} 1$/m);
});

// Last: it closes the database.
test('database_up drops to 0 when SQLite is gone, and the scrape still answers', async () => {
  closeDb();
  const { status, text } = await scrape();
  assert.equal(status, 200);
  assert.match(text, /^big10survivor_database_up 0$/m);
});
