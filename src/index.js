import 'dotenv/config';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { initDb, closeDb } from './db/index.js';
import { createApp } from './app.js';
import { createMetricsApp } from './metricsApp.js';
import { createShutdown } from './lifecycle.js';
import { startScoreUpdater } from './jobs/scoreUpdater.js';
import { startAutoPicker } from './jobs/autoPicker.js';
import { startScheduleSeeder } from './services/schedule.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3002;
// Prometheus scrapes this port; it is not exposed through the public route.
const METRICS_PORT = process.env.METRICS_PORT || 9090;

const app = createApp({
  distPath: process.env.NODE_ENV === 'production' ? join(__dirname, '..', 'dist') : undefined,
});

initDb();
const seeder = startScheduleSeeder();
const scores = startScoreUpdater();
const picker = startAutoPicker();

const server = app.listen(PORT);
const metricsServer = createMetricsApp().listen(METRICS_PORT);
// Losing the metrics endpoint should not take the app down with it, so a bind failure is
// logged and the site keeps serving (unlike the public listener, which shuts down).
metricsServer.on('error', err => {
  console.error(`Metrics server failed on port ${METRICS_PORT}:`, err);
});
// 'listening' (not the listen callback, which Express 5 also calls with a bind error).
server.once('listening', () => {
  console.log(`Big 10 Survivor server running on port ${PORT}`);
});

const shutdown = createShutdown({
  server,
  closeDb,
  stopJobs: async () => {
    seeder.stop();
    picker.stop();
    scores.stop();
    // Wait for a scrape that is in flight: it reads SQLite, which closes once this resolves.
    await new Promise(resolve => {
      metricsServer.close(resolve);
      metricsServer.closeIdleConnections?.(); // keep-alive scrape sockets would otherwise hold close() open
    });
    // Let a score update or a schedule seed that is mid-flight finish its writes.
    await Promise.all([scores.idle(), seeder.idle()]);
  },
});

server.on('error', err => {
  console.error('Server failed to start:', err);
  shutdown('server error', 1);
});
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
// A bug we didn't anticipate: log it and restart cleanly rather than limp on in an unknown state.
process.on('uncaughtException', err => {
  console.error('Uncaught exception:', err);
  shutdown('uncaughtException', 1);
});
// Cron jobs catch their own errors, so a stray rejection is a bug but not a reason to drop requests.
process.on('unhandledRejection', reason => {
  console.error('Unhandled promise rejection:', reason);
});
