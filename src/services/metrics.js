import client from '@prometheus-io/client';
import { query } from '../db/index.js';
import { getJobHealth } from './healthState.js';

// Scraped from /metrics, which is unauthenticated: only process stats, job timestamps and
// a database up/down flag live here. Error text stays in the logs.

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry, prefix: 'big10survivor_' });

new client.Gauge({
  name: 'big10survivor_database_up',
  help: '1 when SQLite answers a SELECT 1, 0 when it does not',
  registers: [registry],
  collect() {
    try {
      query('SELECT 1');
      this.set(1);
    } catch {
      this.set(0);
    }
  },
});

// Per pod and in memory (see healthState.js), so a restart forgets them until the next run.
const jobGauge = (name, help, value) => new client.Gauge({
  name,
  help,
  labelNames: ['job'],
  registers: [registry],
  collect() {
    this.reset();
    for (const [job, state] of Object.entries(getJobHealth())) {
      const v = value(state);
      if (v != null) this.set({ job }, v);
    }
  },
});

const seconds = iso => (iso ? new Date(iso).getTime() / 1000 : null);

jobGauge('big10survivor_job_last_success_timestamp_seconds',
  'Unix time of the last successful run of a background job (per pod)', s => seconds(s.lastSuccessAt));
jobGauge('big10survivor_job_last_error_timestamp_seconds',
  'Unix time of the last failed run of a background job (per pod)', s => seconds(s.lastErrorAt));
// 1 when the latest attempt succeeded, 0 when it failed; absent until the job has run once.
jobGauge('big10survivor_job_last_run_ok',
  '1 when the most recent run of a background job succeeded, 0 when it failed (per pod)', s => {
    if (!s.lastSuccessAt && !s.lastErrorAt) return null;
    return s.lastErrorAt && (!s.lastSuccessAt || s.lastErrorAt > s.lastSuccessAt) ? 0 : 1;
  });
