import './helpers.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { calculateResult } from '../src/services/results.js';
import { isPickVisible } from '../src/services/pickVisibility.js';
import { normalizeBigTenName, isBigTenTeam, BIG_TEN_TEAMS } from '../shared/bigTenTeams.js';

describe('calculateResult', () => {
  const final = (home, away) => ({ status: 'complete', home_score: home, away_score: away });

  test('pending until the game is complete', () => {
    assert.equal(calculateResult({ picked_team: 'home' }, { status: 'in_progress', home_score: 7, away_score: 0 }), 'pending');
  });
  test('pending when scores are missing', () => {
    assert.equal(calculateResult({ picked_team: 'home' }, { status: 'complete', home_score: null, away_score: null }), 'pending');
  });
  test('home and away picks win and lose by score', () => {
    assert.equal(calculateResult({ picked_team: 'home' }, final(24, 10)), 'win');
    assert.equal(calculateResult({ picked_team: 'home' }, final(10, 24)), 'loss');
    assert.equal(calculateResult({ picked_team: 'away' }, final(10, 24)), 'win');
    assert.equal(calculateResult({ picked_team: 'away' }, final(24, 10)), 'loss');
  });
  test('a tie is a loss, and 0 is a real score', () => {
    assert.equal(calculateResult({ picked_team: 'home' }, final(17, 17)), 'loss');
    assert.equal(calculateResult({ picked_team: 'away' }, final(7, 0)), 'loss');
    assert.equal(calculateResult({ picked_team: 'home' }, final(7, 0)), 'win');
  });
});

describe('isPickVisible', () => {
  const now = new Date('2030-09-01T12:00:00Z');
  const pick = (userId, commence) => ({ user_id: userId, commence_time: commence });

  test('owner always sees their own pick', () => {
    assert.equal(isPickVisible(pick(1, '2030-09-02T00:00:00Z'), 1, now), true);
  });
  test('others see it only once the game has kicked off', () => {
    assert.equal(isPickVisible(pick(2, '2030-09-02T00:00:00Z'), 1, now), false);
    assert.equal(isPickVisible(pick(2, '2030-09-01T11:00:00Z'), 1, now), true);
  });
  test('visible at the exact kickoff instant', () => {
    assert.equal(isPickVisible(pick(2, '2030-09-01T12:00:00Z'), 1, now), true);
  });
});

describe('Big Ten team names', () => {
  test('matches ESPN display names exactly, case-insensitively', () => {
    assert.equal(normalizeBigTenName('Ohio State Buckeyes'), 'Ohio State');
    assert.equal(normalizeBigTenName('  michigan state spartans '), 'Michigan State');
    assert.equal(normalizeBigTenName('Michigan'), 'Michigan');
  });
  test('does not substring-match other schools', () => {
    for (const name of ['Eastern Illinois Panthers', 'Iowa State Cyclones', 'Miami (OH) RedHawks', '', null]) {
      assert.equal(isBigTenTeam(name), false, String(name));
    }
  });
  test('Michigan and Michigan State stay distinct', () => {
    assert.notEqual(normalizeBigTenName('Michigan Wolverines'), normalizeBigTenName('Michigan State Spartans'));
  });
  test('has all 18 teams', () => assert.equal(BIG_TEN_TEAMS.length, 18));
});
