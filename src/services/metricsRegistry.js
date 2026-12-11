import client from '@prometheus-io/client';

// The shared Prometheus registry, plus the metrics the app increments as it
// runs (HTTP traffic, ESPN calls). This module deliberately does NOT import the
// database: services like espn.js record into these metrics, and db/index.js
// opens SQLite at import time, so pulling it in here would make every importer
// of espn.js open a database. The db-backed gauges — the database up/down flag,
// the job timestamps and the pool gauges — live in metrics.js, which imports
// the registry from here.

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry, prefix: 'big10survivor_' });

// --- HTTP traffic, recorded by middleware/httpMetrics.js on the main app ---

// `route` is the matched route pattern (e.g. /api/picks/:pickId), never the
// raw URL, and requests with no concrete route fold into three fixed labels
// (spa, static, unmatched), so a scanner hitting random paths can't create
// unbounded series. `status` rides on the counter (for a 5xx-rate alert) but
// is left off the histogram: latency is read per route, and keeping status out
// of it bounds the series count.
export const httpRequests = new client.Counter({
  name: 'big10survivor_http_requests_total',
  help: 'HTTP requests served by the main app, by method, route pattern and status',
  labelNames: ['method', 'route', 'status'],
  registers: [registry],
});

export const httpDuration = new client.Histogram({
  name: 'big10survivor_http_request_duration_seconds',
  help: 'HTTP request duration in seconds, by method and route pattern',
  labelNames: ['method', 'route'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry],
});

// --- ESPN calls, recorded by services/espn.js where the requests are made ---

// Counted at the call site, not probed, so it reflects real outbound traffic.
// `target` is the ESPN path (scoreboard); it is not named `endpoint` because Prometheus
// stamps its own `endpoint` label on scraped series (as it does `job`); `outcome` is ok or error.
export const espnRequests = new client.Counter({
  name: 'big10survivor_espn_requests_total',
  help: 'Outbound ESPN API requests, by target and outcome',
  labelNames: ['target', 'outcome'],
  registers: [registry],
});

export const espnDuration = new client.Histogram({
  name: 'big10survivor_espn_request_duration_seconds',
  help: 'Outbound ESPN API request duration in seconds, by target',
  labelNames: ['target'],
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry],
});
