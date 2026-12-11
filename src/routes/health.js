import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { query } from '../db/index.js';
import { getJobHealth, jobsDegraded } from '../services/healthState.js';

const { version } = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../package.json'), 'utf8')
);

// Probes must stay fast and must not call ESPN: a dead feed should not restart the pod.
// These routes are unauthenticated, so they return timestamps and a verdict, never error text.

function databaseOk() {
  try {
    query('SELECT 1');
    return true;
  } catch (err) {
    console.error('Database health check failed:', err.message);
    return false;
  }
}

export function liveness(_req, res) {
  res.json({ status: 'ok' });
}

export function readiness(_req, res) {
  if (!databaseOk()) return res.status(503).json({ status: 'down' });
  res.json({ status: 'ok' });
}

export function status(_req, res) {
  const database = databaseOk();
  const body = {
    version,
    uptimeSeconds: Math.floor(process.uptime()),
    checks: { database: { ok: database }, jobs: getJobHealth() },
  };
  if (!database) return res.status(503).json({ status: 'down', ...body });
  res.json({ status: jobsDegraded() ? 'degraded' : 'ok', ...body });
}
