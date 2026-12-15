import { query, transaction } from '../db/index.js';
import { isBigTenTeam, normalizeBigTenName } from './espn.js';
import { currentSeason, getEntry, isSeasonOver } from './season.js';
import { getCurrentWeek } from './schedule.js';
import { isDeadGame } from './gameStatus.js';
import { MAX_DOUBLE_WEEKS, doublePickPlan, doubledWeeks, pickCountsByWeek } from './doublePickPlan.js';

export class PickError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Shared by the manual "make a pick" endpoint (routes/picks.js) and the
// planned-pick auto-submitter (jobs/autoPicker.js), so both paths enforce
// identical pool rules — used-team, weekly cap, double-pick cap, elimination,
// kickoff lock — with no risk of the two drifting apart.
export function submitPick(args) {
  // The rule checks and the insert stand or fall together, so they can never be
  // separated by another write (nested calls, like the auto-picker's, join in).
  return transaction(() => submitPickInTransaction(args));
}

function submitPickInTransaction({ userId, gameId, pickedTeam }) {
  if (!gameId || !pickedTeam) {
    throw new PickError(400, 'gameId and pickedTeam required');
  }

  if (!['home', 'away'].includes(pickedTeam)) {
    throw new PickError(400, 'pickedTeam must be "home" or "away"');
  }

  // Fetch game
  const { rows: gameRows } = query('SELECT * FROM games WHERE id = $1', [gameId]);
  if (gameRows.length === 0) {
    throw new PickError(404, 'Game not found');
  }
  const game = gameRows[0];

  if (isDeadGame(game.status)) {
    throw new PickError(400, `That game has been ${game.status} and can't be picked`);
  }

  // Check game hasn't started
  const now = new Date();
  const kickoff = new Date(game.commence_time);
  // An unreadable kickoff time compares false either way, so treat it as locked.
  if (Number.isNaN(kickoff.getTime()) || now >= kickoff) {
    throw new PickError(400, 'Game has already started — picks are locked');
  }

  // Check user is playing this season and still alive
  if (game.season !== currentSeason()) {
    throw new PickError(400, 'That game is not part of the current season');
  }
  // Picks are only open for the active week; later weeks open as it finishes.
  if (game.week_number !== getCurrentWeek(game.season)) {
    throw new PickError(400, `Picks are only open for week ${getCurrentWeek(game.season)}`);
  }
  if (isSeasonOver(game.season, now)) {
    throw new PickError(400, `The ${game.season} season is over`);
  }
  const entry = getEntry(userId, game.season);
  if (!entry) {
    throw new PickError(400, `You haven't joined the ${game.season} pool`);
  }
  if (entry.is_eliminated) {
    throw new PickError(400, 'You have been eliminated from the pool');
  }

  // Check the picked team is a Big Ten team
  const pickedTeamName = pickedTeam === 'home' ? game.home_team : game.away_team;
  if (!isBigTenTeam(pickedTeamName)) {
    throw new PickError(400, 'You can only pick Big Ten teams');
  }

  // Normalize the team name
  const normalizedTeamName = normalizeBigTenName(pickedTeamName);

  // Check user hasn't already picked this game
  const { rows: existingGamePick } = query(
    'SELECT id FROM picks WHERE user_id = $1 AND game_id = $2',
    [userId, gameId]
  );
  if (existingGamePick.length > 0) {
    throw new PickError(400, 'You already have a pick for this game');
  }

  // Check user hasn't already used this team this season. Compares normalized
  // (exact) team names in JS rather than a SQL LIKE — a substring match would
  // wrongly treat "Michigan" as already used by a "Michigan State" pick.
  const { rows: seasonPickTeams } = query(
    `SELECT p.picked_team, g.home_team, g.away_team FROM picks p
     JOIN games g ON p.game_id = g.id
     WHERE p.user_id = $1 AND p.season = $2`,
    [userId, game.season]
  );
  const alreadyUsedTeam = seasonPickTeams.some(p => {
    const rawName = p.picked_team === 'home' ? p.home_team : p.away_team;
    return normalizeBigTenName(rawName) === normalizedTeamName;
  });
  if (alreadyUsedTeam) {
    throw new PickError(400, `You have already used ${normalizedTeamName} this season`);
  }

  // Check user hasn't exceeded 2 picks this week
  const { rows: weekPicks } = query(
    'SELECT id FROM picks WHERE user_id = $1 AND week_number = $2 AND season = $3',
    [userId, game.week_number, game.season]
  );
  if (weekPicks.length >= 2) {
    throw new PickError(400, 'You can only make 2 picks per week');
  }

  // If this would be a second pick this week (a double), enforce the 5-week cap.
  // Weeks charged by a cancellation count too (see doubledWeeks). This week is
  // left out: if it is charged already, doubling it again costs nothing more.
  if (weekPicks.length === 1) {
    const others = doubledWeeks(userId, game.season).filter(w => w !== game.week_number);
    if (others.length >= MAX_DOUBLE_WEEKS) {
      throw new PickError(400, 'You have already used all 5 double-pick weeks this season');
    }
  }

  // Insert pick
  const result = query(
    `INSERT INTO picks (user_id, game_id, week_number, season, picked_team)
     VALUES ($1, $2, $3, $4, $5)`,
    [userId, gameId, game.week_number, game.season, pickedTeam]
  );

  const { rows: newPick } = query(
    `SELECT p.*, g.home_team, g.away_team, g.home_abbr, g.away_abbr,
            g.commence_time, g.status as game_status
     FROM picks p JOIN games g ON p.game_id = g.id
     WHERE p.id = $1`,
    [result.lastInsertRowid]
  );

  const { message: warning } = doublePickPlan({
    week: game.week_number,
    picksByWeek: pickCountsByWeek(userId, game.season),
    doubledWeeks: doubledWeeks(userId, game.season),
  });

  const pick = newPick[0];
  return {
    pick: {
      ...pick,
      picked_team_name: pick.picked_team === 'home'
        ? normalizeBigTenName(pick.home_team) || pick.home_team
        : normalizeBigTenName(pick.away_team) || pick.away_team,
      picked_team_abbr: pick.picked_team === 'home' ? pick.home_abbr : pick.away_abbr,
    },
    warning,
  };
}
