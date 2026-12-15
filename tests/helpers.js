// Shared test setup. Import this FIRST in every test file: it points the app at a
// throwaway SQLite file before src/db/index.js opens its connection (node --test
// runs each file in its own process, so files never share a database).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import express from 'express';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';

const dir = mkdtempSync(join(tmpdir(), 'b10survivor-test-'));
process.env.DB_PATH = join(dir, 'test.db');
process.env.JWT_SECRET = 'test-secret';
after(() => rmSync(dir, { recursive: true, force: true }));

const { initDb, query: dbQuery } = await import('../src/db/index.js');
initDb();

export const query = dbQuery;
export const HOUR = 3600e3;

// A future year, so the calendar check in isSeasonOver() never ends the pool.
export const YEAR = new Date().getFullYear() + 1;

const DISPLAY = {
  Illinois: 'Illinois Fighting Illini', Indiana: 'Indiana Hoosiers', Iowa: 'Iowa Hawkeyes',
  Maryland: 'Maryland Terrapins', Michigan: 'Michigan Wolverines',
  'Michigan State': 'Michigan State Spartans', Minnesota: 'Minnesota Golden Gophers',
  Nebraska: 'Nebraska Cornhuskers', Northwestern: 'Northwestern Wildcats',
  'Ohio State': 'Ohio State Buckeyes', 'Penn State': 'Penn State Nittany Lions',
  Purdue: 'Purdue Boilermakers', Rutgers: 'Rutgers Scarlet Knights',
  Wisconsin: 'Wisconsin Badgers', Oregon: 'Oregon Ducks', UCLA: 'UCLA Bruins',
  USC: 'USC Trojans', Washington: 'Washington Huskies',
};
const displayName = name => DISPLAY[name] || name;

// Empties every table and leaves exactly one open season (YEAR).
export function resetWorld() {
  for (const t of ['voided_picks', 'picks', 'planned_picks', 'split_votes', 'season_entries', 'games', 'users']) {
    query(`DELETE FROM ${t}`);
  }
  query('DELETE FROM seasons');
  query('INSERT INTO seasons (year, entry_fee, registration_closes_at) VALUES ($1, 25, $2)',
    [YEAR, new Date(Date.now() + 24 * HOUR).toISOString()]);
  gameSeq = 0;
  userSeq = 0;
}

let userSeq = 0;
// Players are entered long before any game by default, so they owe a pick for every
// week that has kicked off. Pass `joinedAt` (a Date) to enter one later.
export function addUser({ admin = false, join = true, joinedAt = new Date('2000-01-01T00:00:00Z') } = {}) {
  const name = `user${++userSeq}`;
  const id = Number(query(
    "INSERT INTO users (username, password_hash, full_name, is_admin) VALUES ($1, 'x', $2, $3)",
    [name, `User ${userSeq}`, admin ? 1 : 0]
  ).lastInsertRowid);
  if (join) {
    query('INSERT INTO season_entries (user_id, season, joined_at) VALUES ($1, $2, $3)',
      [id, YEAR, joinedAt.toISOString().slice(0, 19).replace('T', ' ')]);
  }
  return id;
}

let gameSeq = 0;
// `startsIn` is ms from now (negative = already kicked off). Teams may be short
// Big Ten names ("Michigan") or any other string ("Akron Zips").
export function addGame({ week = 1, home, away, startsIn = 2 * HOUR, status = 'scheduled', homeScore = null, awayScore = null }) {
  return Number(query(
    `INSERT INTO games (espn_id, home_team, away_team, home_abbr, away_abbr, week_number, season,
                        commence_time, status, home_score, away_score)
     VALUES ($1, $2, $3, 'H', 'A', $4, $5, $6, $7, $8, $9)`,
    [`test-${++gameSeq}`, displayName(home), displayName(away), week, YEAR,
     new Date(Date.now() + startsIn).toISOString(), status, homeScore, awayScore]
  ).lastInsertRowid);
}

export function finishGame(gameId, homeScore, awayScore) {
  query("UPDATE games SET status = 'complete', home_score = $2, away_score = $3, commence_time = $4 WHERE id = $1",
    [gameId, homeScore, awayScore, new Date(Date.now() - 5 * HOUR).toISOString()]);
}

// Inserts a pick directly, skipping every rule in submitPick().
export function addPick(userId, gameId, side = 'home', result = 'pending') {
  const { week_number: week } = query('SELECT week_number FROM games WHERE id = $1', [gameId]).rows[0];
  return Number(query(
    'INSERT INTO picks (user_id, game_id, week_number, season, picked_team, result) VALUES ($1, $2, $3, $4, $5, $6)',
    [userId, gameId, week, YEAR, side, result]
  ).lastInsertRowid);
}

export function tokenFor(userId, { admin = false } = {}) {
  return jwt.sign({ userId, username: `user${userId}`, isAdmin: admin }, process.env.JWT_SECRET);
}

// Records and rejects any outbound request that is not to the local test
// server, so a scrape or probe that reaches ESPN fails the suite. Tests that
// exercise ESPN itself mock axios.get directly, which bypasses the guard.
export async function guardNetwork() {
  const { default: axios } = await import('axios');
  const blocked = [];
  const realFetch = globalThis.fetch;
  const realAdapter = axios.defaults.adapter;

  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== '127.0.0.1') {
      blocked.push(url.href);
      return Promise.reject(new Error(`Blocked outbound fetch to ${url.href}`));
    }
    return realFetch(input, init);
  };
  axios.defaults.adapter = config => {
    blocked.push(config.url);
    return Promise.reject(new Error(`Blocked outbound axios request to ${config.url}`));
  };

  return {
    blocked,
    restore() {
      globalThis.fetch = realFetch;
      axios.defaults.adapter = realAdapter;
    },
  };
}

// Mounts routers on a bare Express app (no cron jobs, no ESPN) and returns a
// tiny client. `as(userId)` sends that user's auth cookie.
export async function startApp(mounts) {
  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  for (const [path, router] of Object.entries(mounts)) app.use(path, router);
  const server = await new Promise(resolve => { const s = app.listen(0, () => resolve(s)); });
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  const as = (userId, opts) => {
    const call = async (method, path, body) => {
      const res = await fetch(base + path, {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(userId ? { cookie: `token=${tokenFor(userId, opts)}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    return {
      get: path => call('GET', path),
      post: (path, body) => call('POST', path, body),
      put: (path, body) => call('PUT', path, body),
      del: path => call('DELETE', path),
    };
  };
  return { as, anon: as(null), port, close: () => new Promise(r => server.close(r)) };
}
