import { resetWorld, addUser, addGame, addPick, finishGame, startApp, query, YEAR } from './helpers.js';
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { doublePickPlan } from '../src/services/doublePickPlan.js';
import { submitPick } from '../src/services/pickSubmission.js';
import { voidPicksOnCancelledGames } from '../src/services/cancelledGames.js';
import picksRouter from '../src/routes/picks.js';
import leaderboardRouter from '../src/routes/leaderboard.js';

// { 1: 1, 2: 1, ... } for `singles` single-pick weeks followed by `doubles` double weeks.
function history({ singles = 0, doubles = 0 }) {
  const out = {};
  let w = 0;
  for (let i = 0; i < doubles; i++) out[++w] = 2;
  for (let i = 0; i < singles; i++) out[++w] = 1;
  return { picksByWeek: out, lastWeek: w };
}
// Plan for a player who has made `h` and is now deciding week lastWeek+1 (no pick yet).
const planAfter = h => doublePickPlan({ week: history(h).lastWeek + 1, picksByWeek: history(h).picksByWeek });

describe('doublePickPlan', () => {
  test('starts with 8 single-pick weeks to spare and no warning', () => {
    const plan = doublePickPlan({ week: 1, picksByWeek: {} });
    assert.equal(plan.singlesLeft, 8);
    assert.equal(plan.status, 'ok');
    assert.equal(plan.message, null);
  });

  test('every single-pick week uses one up; doubles do not', () => {
    assert.equal(planAfter({ singles: 4 }).singlesLeft, 4);
    assert.equal(planAfter({ doubles: 3, singles: 3 }).singlesLeft, 5);
    assert.equal(planAfter({ doubles: 5, singles: 2 }).doublesLeft, 0);
  });

  test('stays quiet at 3 spare weeks, heads-up at 2 and 1, urgent at 0', () => {
    assert.equal(planAfter({ singles: 5 }).status, 'ok');
    const two = planAfter({ singles: 6 });
    assert.equal(two.status, 'low');
    assert.match(two.message, /only have 2 single-pick weeks left/);
    const one = planAfter({ singles: 7 });
    assert.equal(one.status, 'low');
    assert.match(one.message, /only have 1 single-pick week left/);
    const zero = planAfter({ singles: 8 });
    assert.equal(zero.status, 'urgent');
    assert.match(zero.message, /double-pick every remaining week/);
  });

  test('weeks charged by a cancelled double count as doubles even with one live pick', () => {
    const plan = doublePickPlan({ week: 7, picksByWeek: { 1: 2, 2: 2, 3: 2, 4: 2, 5: 1, 6: 1 }, doubledWeeks: [1, 2, 3, 4, 5] });
    assert.equal(plan.doublesLeft, 0);
  });

  test('flags when all 18 teams can no longer be used', () => {
    const plan = planAfter({ singles: 9 });
    assert.equal(plan.status, 'impossible');
    assert.match(plan.message, /no longer use all 18 teams/);
  });

  test('the current week counts as available until the player has picked in it', () => {
    const before = doublePickPlan({ week: 7, picksByWeek: { 1: 1, 2: 1, 3: 1, 4: 1, 5: 1, 6: 1 } });
    const after = doublePickPlan({ week: 7, picksByWeek: { 1: 1, 2: 1, 3: 1, 4: 1, 5: 1, 6: 1, 7: 1 } });
    assert.equal(before.singlesLeft, 2);
    assert.equal(after.singlesLeft, 1);
  });

  test('no warning once all 5 doubles are used', () => {
    for (const singles of [0, 3, 8]) {
      const plan = planAfter({ doubles: 5, singles });
      assert.equal(plan.status, 'ok', `singles=${singles}`);
      assert.equal(plan.message, null);
    }
  });

  test('front-loading doubles leaves the same spare weeks as before', () => {
    assert.equal(planAfter({ doubles: 5 }).singlesLeft, 8);
  });
});

describe('double-pick warning in the app', () => {
  const TEAMS = ['Illinois', 'Indiana', 'Iowa', 'Maryland', 'Michigan', 'Michigan State', 'Minnesota', 'Nebraska', 'Northwestern', 'Ohio State'];
  let app, user;

  // `n` finished single-pick weeks, then an open game for the next week.
  function playSingles(userId, n) {
    for (let w = 1; w <= n; w++) {
      const g = addGame({ week: w, home: TEAMS[w - 1], away: 'Akron Zips' });
      addPick(userId, g, 'home', 'win');
      finishGame(g, 20, 10);
    }
    return addGame({ week: n + 1, home: 'Penn State', away: 'Akron Zips' });
  }

  before(async () => { app = await startApp({ '/picks': picksRouter, '/lb': leaderboardRouter }); });
  after(() => app.close());
  beforeEach(() => { resetWorld(); user = addUser(); addUser(); });

  test('no warning on an early pick', () => {
    const g = playSingles(user, 0);
    assert.equal(submitPick({ userId: user, gameId: g, pickedTeam: 'home' }).warning, null);
  });

  test('pick response warns once only a couple of single weeks remain', () => {
    const g = playSingles(user, 5); // this pick is the 6th single week
    assert.match(submitPick({ userId: user, gameId: g, pickedTeam: 'home' }).warning, /only have 2 single-pick weeks left/);
  });

  test('pick response says to double every week once none are left', () => {
    const g = playSingles(user, 7); // this pick is the 8th single week
    assert.match(submitPick({ userId: user, gameId: g, pickedTeam: 'home' }).warning, /double-pick every remaining week/);
  });

  test('doubling in a week eases an urgent warning back to a heads-up', () => {
    const g = playSingles(user, 7);
    const second = addGame({ week: 8, home: 'Purdue', away: 'Akron Zips' });
    submitPick({ userId: user, gameId: g, pickedTeam: 'home' });
    const { warning } = submitPick({ userId: user, gameId: second, pickedTeam: 'home' });
    // The first pick made it urgent; doubling gives back a spare week, so it eases to a heads-up.
    assert.match(warning, /only have 1 single-pick week left/);
  });

  test('GET /picks/my-teams returns the plan', async () => {
    playSingles(user, 6);
    const { body } = await app.as(user).get(`/picks/my-teams?season=${YEAR}`);
    assert.equal(body.doublePlan.status, 'low');
    assert.equal(body.doublePlan.singlesLeft, 2);
  });

  describe('after a cancellation voids half of a double week', () => {
    // Weeks 1-5 double, then week 5's second game is cancelled; week 6 is open.
    function setup() {
      for (let w = 1; w <= 5; w++) {
        for (const t of TEAMS.slice((w - 1) * 2, w * 2)) {
          const g = addGame({ week: w, home: t, away: 'Akron Zips' });
          addPick(user, g, 'home', 'win');
          finishGame(g, 20, 10);
        }
      }
      query("UPDATE games SET status = 'cancelled' WHERE id = (SELECT game_id FROM picks WHERE user_id = $1 AND week_number = 5 ORDER BY id DESC LIMIT 1)", [user]);
      voidPicksOnCancelledGames();
      addGame({ week: 6, home: 'Penn State', away: 'Akron Zips' });
    }

    test('/picks/my-teams charges the voided week and reports the cap', async () => {
      setup();
      const { body } = await app.as(user).get(`/picks/my-teams?season=${YEAR}`);
      assert.equal(body.doubleWeeksUsed, 5);
      assert.equal(body.doubleCapReached, true);
      assert.equal(body.doublePlan.doublesLeft, 0);
    });

    test('the cap is not reached while the voided week itself is the open one', async () => {
      setup();
      addGame({ week: 5, home: 'Purdue', away: 'Akron Zips' }); // a replacement game keeps week 5 open
      const { body } = await app.as(user).get(`/picks/my-teams?season=${YEAR}`);
      assert.equal(body.doubleWeeksUsed, 5);
      assert.equal(body.doubleCapReached, false); // the other four doubles leave room to re-double week 5
    });

    test('/picks/my-season lists the charged weeks', async () => {
      setup();
      const { body } = await app.as(user).get(`/picks/my-season?season=${YEAR}`);
      assert.deepEqual(body.doubledWeeks, [1, 2, 3, 4, 5]);
    });

    test('the leaderboard plan agrees with the server', async () => {
      setup();
      const { body } = await app.as(user).get('/lb');
      assert.equal(body.leaderboard.find(p => p.id === user).doublePlan.doublesLeft, 0);
    });
  });

  test('the leaderboard returns each player\'s plan and drops needsDoublePick', async () => {
    playSingles(user, 6);
    const { body } = await app.as(user).get('/lb');
    const row = body.leaderboard.find(p => p.id === user);
    assert.equal(row.doublePlan.status, 'low');
    assert.match(row.doublePlan.message, /only have 2 single-pick weeks left/);
    assert.equal('needsDoublePick' in row, false);
  });
});
