import { resetWorld, addUser, addGame, addPick, finishGame, query, YEAR, HOUR } from './helpers.js';
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { submitPick, PickError } from '../src/services/pickSubmission.js';
import { voidPicksOnCancelledGames } from '../src/services/cancelledGames.js';

const rejects = (fn, status, re) =>
  assert.throws(fn, e => e instanceof PickError && e.status === status && re.test(e.message), `expected ${status} ${re}`);

describe('submitPick', () => {
  let user;
  beforeEach(() => { resetWorld(); user = addUser(); });

  test('records a valid pick and returns the team name', () => {
    const g = addGame({ home: 'Michigan', away: 'Akron Zips' });
    const { pick, warning } = submitPick({ userId: user, gameId: g, pickedTeam: 'home' });
    assert.equal(pick.picked_team_name, 'Michigan');
    assert.equal(pick.result, 'pending');
    assert.equal(warning, null);
  });

  describe('input', () => {
    test('requires gameId and pickedTeam', () => {
      rejects(() => submitPick({ userId: user }), 400, /required/);
    });
    test('pickedTeam must be home or away', () => {
      const g = addGame({ home: 'Michigan', away: 'Purdue' });
      rejects(() => submitPick({ userId: user, gameId: g, pickedTeam: 'both' }), 400, /home.*away/);
    });
    test('unknown game is a 404', () => {
      rejects(() => submitPick({ userId: user, gameId: 9999, pickedTeam: 'home' }), 404, /not found/i);
    });
    test('only Big Ten teams can be picked', () => {
      const g = addGame({ home: 'Michigan', away: 'Akron Zips' });
      rejects(() => submitPick({ userId: user, gameId: g, pickedTeam: 'away' }), 400, /Big Ten/);
    });
  });

  describe('current week only', () => {
    test('rejects a later week while the current one is unfinished', () => {
      addGame({ week: 1, home: 'Michigan', away: 'Purdue' });
      const wk2 = addGame({ week: 2, home: 'Iowa', away: 'Indiana', startsIn: 8 * 24 * HOUR });
      rejects(() => submitPick({ userId: user, gameId: wk2, pickedTeam: 'home' }), 400, /only open for week 1/);
    });
    test('opens the next week once every earlier game is final', () => {
      const wk1 = addGame({ week: 1, home: 'Michigan', away: 'Purdue' });
      const wk2 = addGame({ week: 2, home: 'Iowa', away: 'Indiana', startsIn: 8 * 24 * HOUR });
      finishGame(wk1, 20, 10);
      assert.ok(submitPick({ userId: user, gameId: wk2, pickedTeam: 'home' }).pick.id);
    });
    test('one unfinished game keeps the whole week current', () => {
      const done = addGame({ week: 1, home: 'Michigan', away: 'Purdue' });
      addGame({ week: 1, home: 'Ohio State', away: 'Rutgers', startsIn: 30 * HOUR });
      const wk2 = addGame({ week: 2, home: 'Iowa', away: 'Indiana', startsIn: 8 * 24 * HOUR });
      finishGame(done, 20, 10);
      rejects(() => submitPick({ userId: user, gameId: wk2, pickedTeam: 'home' }), 400, /only open for week 1/);
    });
  });

  describe('eligibility', () => {
    test('locked once the game has kicked off', () => {
      const g = addGame({ home: 'Michigan', away: 'Purdue', startsIn: -HOUR, status: 'in_progress' });
      rejects(() => submitPick({ userId: user, gameId: g, pickedTeam: 'home' }), 400, /already started/);
    });
    test('must have joined the season', () => {
      const outsider = addUser({ join: false });
      const g = addGame({ home: 'Michigan', away: 'Purdue' });
      rejects(() => submitPick({ userId: outsider, gameId: g, pickedTeam: 'home' }), 400, /haven't joined/);
    });
    test('eliminated players cannot pick', () => {
      addUser(); // someone still alive, otherwise the whole pool is over
      query('UPDATE season_entries SET is_eliminated = 1, eliminated_week = 1 WHERE user_id = $1', [user]);
      const g = addGame({ home: 'Michigan', away: 'Purdue' });
      rejects(() => submitPick({ userId: user, gameId: g, pickedTeam: 'home' }), 400, /eliminated/);
    });
    test('cannot pick the same game twice', () => {
      const g = addGame({ home: 'Michigan', away: 'Purdue' });
      submitPick({ userId: user, gameId: g, pickedTeam: 'home' });
      rejects(() => submitPick({ userId: user, gameId: g, pickedTeam: 'away' }), 400, /already have a pick/);
    });
  });

  describe('team reuse', () => {
    test('cannot reuse a team in a later week', () => {
      const wk1 = addGame({ week: 1, home: 'Michigan', away: 'Purdue' });
      addPick(user, wk1, 'home', 'win');
      finishGame(wk1, 20, 10);
      const wk2 = addGame({ week: 2, home: 'Iowa', away: 'Michigan', startsIn: 8 * 24 * HOUR });
      rejects(() => submitPick({ userId: user, gameId: wk2, pickedTeam: 'away' }), 400, /already used Michigan/);
    });
    test('Michigan State does not count as having used Michigan', () => {
      const wk1 = addGame({ week: 1, home: 'Michigan State', away: 'Purdue' });
      addPick(user, wk1, 'home', 'win');
      finishGame(wk1, 20, 10);
      const wk2 = addGame({ week: 2, home: 'Michigan', away: 'Iowa', startsIn: 8 * 24 * HOUR });
      assert.ok(submitPick({ userId: user, gameId: wk2, pickedTeam: 'home' }).pick.id);
    });
    test('a team used by another player is still available', () => {
      const other = addUser();
      const g = addGame({ home: 'Michigan', away: 'Purdue' });
      submitPick({ userId: other, gameId: g, pickedTeam: 'home' });
      assert.ok(submitPick({ userId: user, gameId: g, pickedTeam: 'home' }).pick.id);
    });
  });

  test('a game whose kickoff time cannot be read is treated as locked', () => {
    const g = addGame({ home: 'Michigan', away: 'Akron Zips' });
    query("UPDATE games SET commence_time = '' WHERE id = $1", [g]);
    rejects(() => submitPick({ userId: user, gameId: g, pickedTeam: 'home' }), 400, /locked/);
  });

  describe('weekly and double-pick limits', () => {
    test('allows two picks in a week but not three', () => {
      const g1 = addGame({ home: 'Michigan', away: 'Akron Zips' });
      const g2 = addGame({ home: 'Ohio State', away: 'Akron Zips' });
      const g3 = addGame({ home: 'Penn State', away: 'Akron Zips' });
      submitPick({ userId: user, gameId: g1, pickedTeam: 'home' });
      submitPick({ userId: user, gameId: g2, pickedTeam: 'home' });
      rejects(() => submitPick({ userId: user, gameId: g3, pickedTeam: 'home' }), 400, /2 picks per week/);
    });

    test('a sixth double-pick week is refused', () => {
      // Weeks 1-5: two picks each (10 distinct teams), all final.
      const teams = ['Illinois', 'Indiana', 'Iowa', 'Maryland', 'Michigan', 'Michigan State', 'Minnesota', 'Nebraska', 'Northwestern', 'Ohio State'];
      for (let w = 1; w <= 5; w++) {
        for (const t of teams.slice((w - 1) * 2, w * 2)) {
          const g = addGame({ week: w, home: t, away: 'Akron Zips' });
          addPick(user, g, 'home', 'win');
          finishGame(g, 20, 10);
        }
      }
      const a = addGame({ week: 6, home: 'Penn State', away: 'Akron Zips' });
      const b = addGame({ week: 6, home: 'Purdue', away: 'Akron Zips' });
      submitPick({ userId: user, gameId: a, pickedTeam: 'home' }); // first pick of week 6 is fine
      rejects(() => submitPick({ userId: user, gameId: b, pickedTeam: 'home' }), 400, /all 5 double-pick weeks/);
    });

    describe('a pick voided by a cancellation', () => {
      const teams = ['Illinois', 'Indiana', 'Iowa', 'Maryland', 'Michigan', 'Michigan State', 'Minnesota', 'Nebraska', 'Northwestern', 'Ohio State'];
      // Double weeks 1..doubles, all final. The last one's second game is cancelled
      // and its pick voided, leaving that week with one pick and one voided.
      function playDoubleWeeks(doubles) {
        for (let w = 1; w <= doubles; w++) {
          for (const t of teams.slice((w - 1) * 2, w * 2)) {
            const g = addGame({ week: w, home: t, away: 'Akron Zips' });
            addPick(user, g, 'home', 'win');
            finishGame(g, 20, 10);
          }
        }
        query("UPDATE games SET status = 'cancelled', home_score = NULL, away_score = NULL WHERE id = (SELECT game_id FROM picks WHERE user_id = $1 AND week_number = $2 ORDER BY id DESC LIMIT 1)", [user, doubles]);
        voidPicksOnCancelledGames();
      }

      test('still counts as a double week toward the cap', () => {
        playDoubleWeeks(5);
        const a = addGame({ week: 6, home: 'Penn State', away: 'Akron Zips' });
        const b = addGame({ week: 6, home: 'Purdue', away: 'Akron Zips' });
        submitPick({ userId: user, gameId: a, pickedTeam: 'home' });
        rejects(() => submitPick({ userId: user, gameId: b, pickedTeam: 'home' }), 400, /all 5 double-pick weeks/);
      });

      const cancel = gameId => {
        query("UPDATE games SET status = 'cancelled' WHERE id = $1", [gameId]);
        voidPicksOnCancelledGames();
      };

      test('a cancelled single pick and its replacement are not a double week', () => {
        playDoubleWeeks(4);
        const first = addGame({ week: 5, home: 'Penn State', away: 'Akron Zips' });
        submitPick({ userId: user, gameId: first, pickedTeam: 'home' });
        cancel(first);
        const replacement = addGame({ week: 5, home: 'Purdue', away: 'Akron Zips' });
        submitPick({ userId: user, gameId: replacement, pickedTeam: 'home' });
        finishGame(replacement, 20, 10);
        // Week 5 only ever held one pick at a time, so a fifth genuine double is still open.
        const a = addGame({ week: 6, home: 'Rutgers', away: 'Akron Zips' });
        const b = addGame({ week: 6, home: 'Wisconsin', away: 'Akron Zips' });
        submitPick({ userId: user, gameId: a, pickedTeam: 'home' });
        submitPick({ userId: user, gameId: b, pickedTeam: 'home' });
        assert.equal(query('SELECT COUNT(*) AS n FROM picks WHERE user_id = $1 AND week_number = 6', [user]).rows[0].n, 2);
      });

      test('two double-pick games cancelled together still charge the week', () => {
        playDoubleWeeks(5);
        const other = query('SELECT game_id FROM picks WHERE user_id = $1 AND week_number = 5', [user]).rows[0].game_id;
        cancel(other); // the surviving pick goes too: the week is empty but was a double
        const a = addGame({ week: 6, home: 'Penn State', away: 'Akron Zips' });
        const b = addGame({ week: 6, home: 'Purdue', away: 'Akron Zips' });
        submitPick({ userId: user, gameId: a, pickedTeam: 'home' });
        rejects(() => submitPick({ userId: user, gameId: b, pickedTeam: 'home' }), 400, /all 5 double-pick weeks/);
      });

      test('does not stop the voided week itself from being doubled again', () => {
        playDoubleWeeks(5);
        const again = addGame({ week: 5, home: 'Penn State', away: 'Akron Zips' });
        submitPick({ userId: user, gameId: again, pickedTeam: 'home' }); // week 5 is back to two picks
        assert.equal(query('SELECT COUNT(*) AS n FROM picks WHERE user_id = $1 AND week_number = 5', [user]).rows[0].n, 2);
      });
    });
  });
});
