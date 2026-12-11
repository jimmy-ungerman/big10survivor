import express from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import { join } from 'node:path';
import { existsSync } from 'node:fs';

import authRouter from './routes/auth.js';
import gamesRouter from './routes/games.js';
import picksRouter from './routes/picks.js';
import leaderboardRouter from './routes/leaderboard.js';
import adminRouter from './routes/admin.js';
import splitRouter from './routes/split.js';
import planRouter from './routes/plan.js';
import seasonRouter from './routes/season.js';
import { liveness, readiness, status } from './routes/health.js';
import { notFound, errorHandler } from './middleware/errors.js';
import { httpMetrics } from './middleware/httpMetrics.js';

const CORS_ORIGIN = process.env.CORS_ORIGIN || 'http://localhost:5174';

function parseTrustProxy(value) {
  if (value === undefined || value === '') return undefined;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return /^\d+$/.test(value) ? Number(value) : value;
}

// Builds the Express app without starting a listener, scheduling cron jobs, or
// calling initDb(). Importing this module does open SQLite (the routers import
// the database), so set DB_PATH before importing it in tests. `distPath` is the
// built frontend.
export function createApp({ distPath } = {}) {
  const app = express();

  // Behind a reverse proxy, req.ip is the proxy's address unless told to trust
  // it. TRUST_PROXY is Express's setting: a number of proxies in front of the app
  // ("2"), "loopback", or a list of proxy addresses/subnets. Prefer one of those.
  // "true" trusts the whole X-Forwarded-For chain, so it is only safe if every
  // proxy in front strips or overwrites forwarded values supplied by the client;
  // otherwise a client can choose the address it is limited as.
  const trustProxy = parseTrustProxy(process.env.TRUST_PROXY);
  if (trustProxy !== undefined) app.set('trust proxy', trustProxy);

  // First, so every request is counted (including ones a later middleware rejects).
  // Skips the health probes and never touches the metrics port (separate app).
  app.use(httpMetrics);

  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
    });
    next();
  });

  app.use(cors({ origin: CORS_ORIGIN, credentials: true }));
  app.use(cookieParser());
  app.use(express.json());

  app.use('/api/auth', authRouter);
  app.use('/api/games', gamesRouter);
  app.use('/api/picks', picksRouter);
  app.use('/api/leaderboard', leaderboardRouter);
  app.use('/api/admin', adminRouter);
  app.use('/api/split', splitRouter);
  app.use('/api/plan', planRouter);
  app.use('/api/season', seasonRouter);

  // Kubernetes probes: liveness is cheap, readiness proves SQLite answers.
  app.get('/healthz', liveness);
  app.get('/readyz', readiness);
  app.get('/api/status', status);
  // Kept for the image's HEALTHCHECK and anything already pointed at it.
  app.get('/api/health', (req, res) => {
    res.json({ ok: true, timestamp: new Date().toISOString() });
  });

  // Unmatched /api requests must not fall through to the SPA shell below.
  app.use('/api', notFound);

  if (distPath && existsSync(distPath)) {
    app.use(express.static(distPath));
    // Express 5 requires a named wildcard (path-to-regexp v8) - bare '*' throws at registration.
    app.get('/*splat', (req, res) => res.sendFile(join(distPath, 'index.html')));
  }

  app.use(errorHandler);
  return app;
}
