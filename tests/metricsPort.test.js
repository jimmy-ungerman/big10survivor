import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Boots the real entry point (src/index.js), so it covers what the unit tests that import
// the app cannot: the second listener and how the process starts and stops with it.

// No host, like the app's own listeners: a 127.0.0.1-only blocker would not conflict with the
// app's wildcard bind on macOS, so the port would not actually be taken.
const listen = () => new Promise(resolve => {
  const s = createServer();
  s.listen(0, () => resolve(s));
});
const freePort = async () => {
  const s = await listen();
  const { port } = s.address();
  await new Promise(resolve => s.close(resolve));
  return port;
};
const until = async (fn, ms = 15_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 100));
  }
};

async function boot(env) {
  const dir = mkdtempSync(join(tmpdir(), 'b10survivor-entry-'));
  let output = '';
  const child = spawn(process.execPath, ['src/index.js'], {
    env: { ...process.env, DB_PATH: join(dir, 'e.db'), JWT_SECRET: 'test-secret', NODE_ENV: 'test', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  return {
    pid: child.pid,
    output: () => output,
    exited,
    stop: async () => {
      child.kill('SIGTERM');
      const result = await Promise.race([exited, new Promise(r => setTimeout(() => r('hung'), 10_000))]);
      if (result === 'hung') child.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
      return result;
    },
  };
}

test('the metrics port serves /metrics and the public port does not, and SIGTERM exits cleanly', async () => {
  const [port, metricsPort] = [await freePort(), await freePort()];
  const app = await boot({ PORT: String(port), METRICS_PORT: String(metricsPort) });
  try {
    await until(() => fetch(`http://127.0.0.1:${port}/api/health`).then(r => r.ok));
    const res = await until(() => fetch(`http://127.0.0.1:${metricsPort}/metrics`).then(r => (r.ok ? r : null)));
    assert.match(await res.text(), /^big10survivor_database_up 1$/m);
    const publicRes = await fetch(`http://127.0.0.1:${port}/metrics`);
    assert.doesNotMatch(await publicRes.text(), /^# TYPE /m);
  } finally {
    assert.deepEqual(await app.stop(), { code: 0, signal: null });
  }
});

test('a metrics port that cannot bind is logged and the site keeps serving', async () => {
  const taken = await listen();
  const port = await freePort();
  const app = await boot({ PORT: String(port), METRICS_PORT: String(taken.address().port) });
  try {
    await until(() => fetch(`http://127.0.0.1:${port}/api/health`).then(r => r.ok));
    await until(() => app.output().includes('Metrics server failed on port'));
    // Still up a moment later: the bind error must not have become an uncaught exception.
    await new Promise(r => setTimeout(r, 500));
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/health`)).status, 200);
    assert.doesNotMatch(app.output(), /Uncaught exception/);
  } finally {
    const result = await app.stop();
    await new Promise(resolve => taken.close(resolve));
    assert.deepEqual(result, { code: 0, signal: null });
  }
});

test('shutdown waits for a scrape that is still in flight on the metrics port', async () => {
  const [port, metricsPort] = [await freePort(), await freePort()];
  const app = await boot({ PORT: String(port), METRICS_PORT: String(metricsPort) });
  let socket;
  try {
    await until(() => fetch(`http://127.0.0.1:${metricsPort}/metrics`).then(r => r.ok));
    // Start a scrape but do not finish sending it: the connection is busy, not idle.
    socket = connect(metricsPort, '127.0.0.1');
    await new Promise(resolve => socket.once('connect', resolve));
    let body = '';
    socket.on('data', d => { body += d; });
    socket.write('GET /metrics HTTP/1.1\r\nHost: x\r\nConnection: close\r\n');
    await new Promise(r => setTimeout(r, 200));

    let exited = false;
    app.exited.then(() => { exited = true; });
    process.kill(app.pid, 'SIGTERM');
    await new Promise(r => setTimeout(r, 1500));
    assert.equal(exited, false, 'the process must not exit while a scrape is still being served');

    socket.write('\r\n'); // the request completes: the scrape is answered, then the process may exit
    assert.deepEqual(await app.exited, { code: 0, signal: null });
    assert.match(body, /^big10survivor_database_up 1$/m, 'the in-flight scrape got its answer');
  } finally {
    socket?.destroy();
  }
});
