import { query } from '../db/index.js';
import { REGULAR_SEASON_WEEKS } from '../config.js';

export const MAX_DOUBLE_WEEKS = 5;

// Show a heads-up once this few single-pick weeks are left to spare.
const HEADS_UP_AT = 2;

// 18 teams in 13 weeks with at most 5 double weeks means every player needs
// exactly 5 doubles to use all 18 teams. What varies is how many weeks they can
// still pick just one team: 8 at the start, minus one per single-pick week.
//
//   weeksLeft   = weeks they can still pick in (the current week counts until
//                 they've picked in it)
//   singlesLeft = weeksLeft - doublesLeft
//
// 0 means every remaining week has to be a double; below 0 they can no longer
// fit all 18 teams.
//
// `picksByWeek` is { [weekNumber]: pickCount } for one player this season.
// `doubledWeeks` is the weeks charged as doubles (see doubledWeeks below); without
// it, weeks with two live picks are the doubles.
export function doublePickPlan({ week, picksByWeek, doubledWeeks }) {
  const counts = Object.values(picksByWeek);
  const doublesUsed = doubledWeeks ? new Set(doubledWeeks).size : counts.filter(n => n >= 2).length;
  const doublesLeft = Math.max(0, MAX_DOUBLE_WEEKS - doublesUsed);
  const weeksLeft = REGULAR_SEASON_WEEKS - week + ((picksByWeek[week] || 0) === 0 ? 1 : 0);
  const singlesLeft = weeksLeft - doublesLeft;

  let status = 'ok';
  let message = null;
  if (doublesLeft > 0) {
    if (singlesLeft < 0) {
      status = 'impossible';
      message = `You can no longer use all 18 teams by the end of week ${REGULAR_SEASON_WEEKS}.`;
    } else if (singlesLeft === 0) {
      status = 'urgent';
      message = 'You must double-pick every remaining week to use all 18 teams.';
    } else if (singlesLeft <= HEADS_UP_AT) {
      status = 'low';
      message = `Heads up: you only have ${singlesLeft} single-pick ${singlesLeft === 1 ? 'week' : 'weeks'} left. After that you must double-pick every remaining week.`;
    }
  }
  return { status, singlesLeft, doublesLeft, weeksLeft, message };
}

export function pickCountsByWeek(userId, season) {
  const { rows } = query(
    'SELECT week_number, COUNT(*) AS n FROM picks WHERE user_id = $1 AND season = $2 GROUP BY week_number',
    [userId, season]
  );
  return Object.fromEntries(rows.map(r => [r.week_number, r.n]));
}

// The weeks that count as doubles toward the cap: two live picks, or a pick voided
// by a cancellation while the week held two. A single pick voided and then replaced
// was never a double, so it isn't charged.
export function doubledWeeks(userId, season) {
  const { rows } = query(
    `SELECT week_number FROM picks WHERE user_id = $1 AND season = $2
     GROUP BY week_number HAVING COUNT(*) >= 2
     UNION
     SELECT week_number FROM voided_picks WHERE user_id = $1 AND season = $2 AND was_double = 1
     ORDER BY week_number`,
    [userId, season]
  );
  return rows.map(r => r.week_number);
}
