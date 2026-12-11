import express from 'express';
import { registry } from './services/metrics.js';

// Prometheus scrapes this on its own port (METRICS_PORT), not the one the public route
// serves, so /metrics is only reachable from inside the cluster. It reads job and database
// state at scrape time and never calls ESPN.
export function createMetricsApp() {
  const app = express();
  app.disable('x-powered-by');
  app.get('/metrics', async (_req, res) => {
    res.set('Content-Type', registry.contentType);
    res.send(await registry.metrics());
  });
  return app;
}
