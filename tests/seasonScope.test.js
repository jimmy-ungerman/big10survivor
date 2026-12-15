// Data is keyed by season: last year's rows must never show up in this year's pool.
// And the schedule routes read the games table only — a request must never reach ESPN.
import { resetWorld, addUser, addGame, addPick, finishGame, startApp, query, YEAR, HOUR } from './helpers.js';
import { test, describe, before, after, beforeEach, mock } from 'node:test';
import axios from 'axios';
import assert from 'node:assert/strict';
import leaderboardRouter from '../src/routes/leaderboard.js';
import adminRouter from '../src/routes/admin.js';
import gamesRouter from '../src/routes/games.js';

const LAST = YEAR - 1;

// Last season: a row of its own, with a finished game and a won pick.
function addLastSeason(userId, { eliminated = 1 } = {}) {
  query('INSERT OR IGNORE INTO seasons (year, entry_fee, registration_closes_at) VALUES ($1, 25, $2)', [LAST, new Date(0).toISOString()]);
  query('INSERT INTO season_entries (user_id, season, is_eliminated, eliminated_week) VALUES ($1, $2, $3, $4)', [userId, LAST, eliminated, eliminated ? 3 : null]);
  const g = Number(query(
    `INSERT INTO games (espn_id, home_team, away_team, home_abbr, away_abbr, week_number, season, commence_time, status, home_score, away_score)
     VALUES ('old-' || $1 || '-' || abs(random()), 'Iowa Hawkeyes', 'Akron Zips', 'IOWA', 'AKR', 1, $1, $2, 'complete', 20, 10)`,
    [LAST, new Date(Date.now() - 400 * 24 * HOUR).toISOString()]).lastInsertRowid);
  query("INSERT INTO picks (user_id, game_id, week_number, season, picked_team, result) VALUES ($1, $2, 1, $3, 'home', 'win')", [userId, g, LAST]);
}

describe('leaderboard and admin lists ignore other seasons', () => {
  let app;
  before(async () => { app = await startApp({ '/lb': leaderboardRouter, '/admin': adminRouter }); });
  after(() => app.close());
  beforeEach(resetWorld);

  test("last year's entry and picks are not on this year's leaderboard", async () => {
    const [me, veteran, newcomer] = [addUser(), addUser(), addUser({ join: false })];
    addLastSeason(veteran); addLastSeason(newcomer);
    addGame({ week: 1, home: 'Michigan', away: 'Akron Zips' });
    const { body } = await app.as(me).get('/lb');
    const byId = new Map(body.leaderboard.map(p => [p.id, p]));
    assert.ok(!byId.has(newcomer), 'a player who only played last year is not listed');
    const vet = byId.get(veteran);
    assert.equal(vet.isEliminated, false, "last year's elimination does not carry over");
    assert.deepEqual(vet.usedTeams ?? [], [], "last year's picks are not this year's used teams");
  });

  test('missing-picks only lists players who joined this season', async () => {
    const [admin, newcomer] = [addUser({ admin: true }), addUser({ join: false })];
    addLastSeason(newcomer, { eliminated: 0 }); // still "alive" in last year's pool
    addGame({ week: 1, home: 'Michigan', away: 'Akron Zips' });
    const { body } = await app.as(admin, { admin: true }).get('/admin/missing-picks');
    assert.equal(body.totalActive, 1, 'only the admin, who is in this season, is active');
    assert.deepEqual(body.missing.map(u => u.id), [admin]);
  });
});

describe('schedule routes never call ESPN', () => {
  let app, realFetch, outbound;
  before(async () => {
    app = await startApp({ '/games': gamesRouter });
    realFetch = globalThis.fetch;
    // ESPN is reached through axios. Fetch is guarded too, but the test's own
    // local requests must still get through.
    const refuse = url => { outbound.push(String(url)); return Promise.reject(new Error(`unexpected outbound request: ${url}`)); };
    mock.method(axios, 'get', refuse);
    mock.method(axios, 'request', refuse);
    mock.method(globalThis, 'fetch', (url, ...rest) =>
      String(url).startsWith('http://127.0.0.1') ? realFetch(url, ...rest) : refuse(url));
  });
  after(async () => { mock.restoreAll(); await app.close(); });
  beforeEach(() => { resetWorld(); outbound = []; });

  test('GET /games and /games/schedule read the seeded table', async () => {
    const user = addUser();
    for (let week = 1; week <= 13; week++) addGame({ week, home: 'Michigan', away: 'Akron Zips', startsIn: week * 24 * HOUR });
    const games = await app.as(user).get('/games');
    const schedule = await app.as(user).get('/games/schedule');
    assert.equal(games.status, 200);
    assert.equal(schedule.status, 200);
    assert.deepEqual(outbound, []);
    // ...and they serve the seeded rows, not an empty list.
    assert.equal(games.body.week, 1);
    assert.deepEqual(games.body.games.map(g => g.home_team), ['Michigan Wolverines']);
    assert.deepEqual(Object.keys(schedule.body.schedule).map(Number), Array.from({ length: 13 }, (_, i) => i + 1));
    for (const week of Object.values(schedule.body.schedule)) {
      assert.deepEqual(week.map(g => g.homeTeam), ['Michigan Wolverines']);
    }
  });
});
