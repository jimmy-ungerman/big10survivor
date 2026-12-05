import { resetWorld, addUser, addGame, addPick, finishGame, startApp, query, YEAR, HOUR } from './helpers.js';
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import leaderboardRouter from '../src/routes/leaderboard.js';
import { applyPlannedPicks } from '../src/jobs/autoPicker.js';

describe('leaderboard order', () => {
  let app;
  before(async () => { app = await startApp({ '/lb': leaderboardRouter }); });
  after(() => app.close());
  beforeEach(resetWorld);

  const out = (userId, week) => query(
    'UPDATE season_entries SET is_eliminated = 1, eliminated_week = $2 WHERE user_id = $1 AND season = $3', [userId, week, YEAR]);
  const names = res => res.body.leaderboard.map(p => p.username);

  // One finished game per week; players "win" the weeks listed.
  function setup(winsByUser) {
    const games = {};
    for (let w = 1; w <= 6; w++) { games[w] = addGame({ week: w, home: 'Michigan', away: 'Akron Zips' }); finishGame(games[w], 20, 10); }
    for (const [userId, weeks] of winsByUser) for (const w of weeks) addPick(userId, games[w], 'home', 'win');
  }

  test('active players first, by weeks survived, then by name', async () => {
    const [alive1, alive2, alive3] = [addUser(), addUser(), addUser()];
    setup([[alive1, [1, 2]], [alive2, [1, 2, 3]], [alive3, [1, 2]]]);
    // alive3 signed up last but sorts first by name, so only a real name tiebreak puts it ahead of alive1.
    query("UPDATE users SET username = 'aardvark' WHERE id = $1", [alive3]);
    const res = await app.as(alive1).get('/lb');
    assert.deepEqual(names(res), ['user2', 'aardvark', 'user1']); // 3 wins first; the 2-win tie falls back to name
  });

  test('eliminated players are ordered by how long they lasted, not just by wins', async () => {
    const [alive, early, late, lateToo] = [addUser(), addUser(), addUser(), addUser()];
    // `late` and `lateToo` lasted to week 6 with 4 wins (week 2 was voided); `early` fell in week 5 with the same 4 wins.
    setup([[alive, [1, 2]], [early, [1, 2, 3, 4]], [late, [1, 3, 4, 5]], [lateToo, [1, 3, 4, 5]]]);
    out(early, 5); out(late, 6); out(lateToo, 6);
    const res = await app.as(alive).get('/lb');
    assert.deepEqual(names(res), ['user1', 'user3', 'user4', 'user2']); // alive, then week 6 (by name), then week 5
  });

  test('lasting longer outranks winning more, even when a voided week left fewer wins', async () => {
    const [alive, earlier, longer] = [addUser(), addUser(), addUser()];
    // `earlier` went out in week 5 with 4 wins; `longer` lasted to week 6 with only 3 (two weeks were voided).
    setup([[alive, [1, 2]], [earlier, [1, 2, 3, 4]], [longer, [1, 4, 5]]]);
    out(earlier, 5); out(longer, 6);
    const res = await app.as(alive).get('/lb');
    assert.deepEqual(names(res), ['user1', 'user3', 'user2']);
  });

  test('players who tie on everything, including a name that compares equal, keep a fixed order', async () => {
    const [alive, a, b] = [addUser(), addUser(), addUser()];
    setup([[alive, [1, 2]], [a, [1, 2]], [b, [1, 2]]]);
    out(a, 3); out(b, 3);
    // Two spellings of the same name (precomposed vs combining accent): localeCompare says
    // they are equal. `b` signed up second but has the smaller code-unit spelling, so only a
    // real fallback (not sign-up order) puts it first.
    query('UPDATE users SET username = $2 WHERE id = $1', [a, 'Jos\u00e9']);
    query('UPDATE users SET username = $2 WHERE id = $1', [b, 'Jose\u0301']);
    const first = names(await app.as(alive).get('/lb'));
    const second = names(await app.as(alive).get('/lb'));
    assert.deepEqual(first, second);
    assert.deepEqual(first.slice(1), ['Jose\u0301', 'Jos\u00e9']);
  });
});

describe('stale planned picks', () => {
  beforeEach(resetWorld);
  const plan = (userId, week, team) => query(
    'INSERT INTO planned_picks (user_id, season, week_number, team_name) VALUES ($1, $2, $3, $4)', [userId, YEAR, week, team]);
  const pickedTeams = userId => query(
    "SELECT g.home_team FROM picks p JOIN games g ON g.id = p.game_id WHERE p.user_id = $1", [userId]
  ).rows.map(r => r.home_team.replace(/ (Buckeyes|Wolverines)$/, ''));
  const remaining = () => query('SELECT week_number, team_name FROM planned_picks ORDER BY week_number, team_name').rows
    .map(r => `${r.week_number}:${r.team_name}`);

  test('rows for weeks that have passed are removed, and the current week is still delivered', async () => {
    const user = addUser(); addUser();
    finishGame(addGame({ week: 1, home: 'Michigan', away: 'Akron Zips' }), 20, 10);
    addGame({ week: 2, home: 'Ohio State', away: 'Akron Zips' });
    addGame({ week: 3, home: 'Iowa', away: 'Akron Zips', startsIn: 8 * 24 * HOUR });
    plan(user, 1, 'Michigan');   // week 1 is over: can never be delivered
    plan(user, 2, 'Ohio State'); // the current week
    plan(user, 3, 'Iowa');       // a future week
    await applyPlannedPicks();
    assert.deepEqual(remaining(), ['3:Iowa']);         // week 1 cleaned, week 2 consumed, week 3 kept
    assert.deepEqual(pickedTeams(user), ['Ohio State']); // and the current plan really became a pick
  });

  test('a plan for a week held open by a postponed game survives, and is delivered once it reopens', async () => {
    const user = addUser(); addUser();
    finishGame(addGame({ week: 1, home: 'Iowa', away: 'Akron Zips' }), 20, 10);
    const postponed = addGame({ week: 1, home: 'Michigan', away: 'Akron Zips', status: 'postponed' });
    addGame({ week: 2, home: 'Ohio State', away: 'Akron Zips', startsIn: 8 * 24 * HOUR });
    plan(user, 1, 'Michigan');
    await applyPlannedPicks();                         // week 2 is "current" while the game is postponed
    assert.deepEqual(remaining(), ['1:Michigan']);     // so the plan must not be thrown away

    query("UPDATE games SET status = 'scheduled' WHERE id = $1", [postponed]); // ESPN reschedules it
    await applyPlannedPicks();
    assert.deepEqual(remaining(), []);
    assert.deepEqual(pickedTeams(user), ['Michigan']);
  });

  test('a plan for a cancelled game is removed (it can never be played)', async () => {
    const user = addUser(); addUser();
    finishGame(addGame({ week: 1, home: 'Iowa', away: 'Akron Zips' }), 20, 10);
    addGame({ week: 1, home: 'Michigan', away: 'Akron Zips', status: 'cancelled' });
    addGame({ week: 2, home: 'Ohio State', away: 'Akron Zips' });
    plan(user, 1, 'Michigan');
    await applyPlannedPicks();
    assert.deepEqual(remaining(), []);
  });

  test('a failed attempt in the current week is still retried, not deleted', async () => {
    const [user] = [addUser(), addUser()];
    addGame({ week: 1, home: 'Michigan', away: 'Akron Zips' });
    const g = addGame({ week: 1, home: 'Ohio State', away: 'Akron Zips' });
    addPick(user, g); // already picked that game, so the planned pick for it fails
    plan(user, 1, 'Ohio State');
    await applyPlannedPicks();
    assert.deepEqual(remaining(), ['1:Ohio State']);
  });

  test('rows left over from an earlier season are removed', async () => {
    const user = addUser(); addUser();
    addGame({ week: 1, home: 'Michigan', away: 'Akron Zips' });
    query('INSERT INTO planned_picks (user_id, season, week_number, team_name) VALUES ($1, $2, 5, $3)', [user, YEAR - 1, 'Iowa']);
    await applyPlannedPicks();
    assert.deepEqual(remaining(), []);
  });
});
