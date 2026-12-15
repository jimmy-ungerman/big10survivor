import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { query } from '../db/index.js';
import { normalizeBigTenName, BIG_TEN_TEAMS } from '../services/espn.js';
import { currentSeason as getSeason, getCurrentWeek } from '../services/schedule.js';
import { getSeasonState } from '../services/season.js';
import { isPickVisible } from '../services/pickVisibility.js';
import { doublePickPlan } from '../services/doublePickPlan.js';

const router = Router();

router.get('/', requireAuth, (req, res) => {
  // Current week/season — derived from the DB (see services/schedule.js)
  const currentSeason = getSeason();
  const currentWeek = getCurrentWeek(currentSeason);
  const { entryFee, over, winnerIds: winningIds } = getSeasonState();

  // Co-winners can all have been eliminated in the same week; they still won, so
  // once the season is over they aren't reported as eliminated.
  const now = new Date();
  const winnerIds = new Set(winningIds);

  // Only players who joined this season
  const { rows: users } = query(
    `SELECT u.id, u.username, u.full_name, u.is_admin, u.must_change_password,
            e.is_eliminated, e.eliminated_week, e.is_paid
     FROM users u
     JOIN season_entries e ON e.user_id = u.id AND e.season = $1
     ORDER BY u.created_at ASC`,
    [currentSeason]
  );

  // Every player's picks in one query, grouped here: one query per player grew with
  // the size of the pool.
  const { rows: everyPick } = query(
    `SELECT p.*, g.home_team, g.away_team, g.home_abbr, g.away_abbr,
            g.commence_time, g.status as game_status
     FROM picks p
     JOIN games g ON p.game_id = g.id
     WHERE p.season = $1
     ORDER BY p.week_number ASC, p.id ASC`,
    [currentSeason]
  );
  // Weeks a cancellation voided half of a double. Earlier weeks only, so nothing
  // about a pick that is still hidden can be read from it.
  const voidedDoubles = new Map();
  for (const row of query(
    'SELECT user_id, week_number FROM voided_picks WHERE season = $1 AND was_double = 1 AND week_number < $2',
    [currentSeason, currentWeek]
  ).rows) {
    if (!voidedDoubles.has(row.user_id)) voidedDoubles.set(row.user_id, new Set());
    voidedDoubles.get(row.user_id).add(row.week_number);
  }
  const picksByUser = new Map();
  for (const pick of everyPick) {
    if (!picksByUser.has(pick.user_id)) picksByUser.set(pick.user_id, []);
    picksByUser.get(pick.user_id).push(pick);
  }

  const leaderboard = users.map(user => {
    const allSeasonPicks = picksByUser.get(user.id) ?? [];

    // Other players' picks stay hidden until their game kicks off. Filtering
    // here keeps every derived field (teams used, history, counts) from leaking
    // a pick that is still open.
    const seasonPicks = allSeasonPicks.filter(p => isPickVisible(p, req.user.userId, now));
    const hiddenPickCount = allSeasonPicks.filter(
      p => p.week_number === currentWeek && !isPickVisible(p, req.user.userId, now)
    ).length;

    // Used teams this season
    const usedTeams = seasonPicks.map(p => {
      const rawName = p.picked_team === 'home' ? p.home_team : p.away_team;
      return normalizeBigTenName(rawName) || rawName;
    });

    // Per-team pick history: team name -> { week, result, isCurrentWeek }
    // Lets the standings grid colour each team by outcome (win / loss / this week).
    const teamHistory = seasonPicks.map(p => {
      const rawName = p.picked_team === 'home' ? p.home_team : p.away_team;
      return {
        team: normalizeBigTenName(rawName) || rawName,
        week: p.week_number,
        result: p.result,
        gameStatus: p.game_status,
        isCurrentWeek: p.week_number === currentWeek,
      };
    });

    // Get this week's picks
    const thisWeekPicks = seasonPicks
      .filter(p => p.week_number === currentWeek)
      .map(p => ({
        id: p.id,
        game_id: p.game_id,
        picked_team: p.picked_team,
        picked_team_name: p.picked_team === 'home'
          ? normalizeBigTenName(p.home_team) || p.home_team
          : normalizeBigTenName(p.away_team) || p.away_team,
        picked_team_abbr: p.picked_team === 'home' ? p.home_abbr : p.away_abbr,
        result: p.result,
        game_status: p.game_status,
        commence_time: p.commence_time,
      }));

    // Weeks survived: weeks where every pick has won. A week with a pick still
    // pending or lost doesn't count (yet).
    const weekGroups = {};
    for (const pick of seasonPicks) {
      if (!weekGroups[pick.week_number]) weekGroups[pick.week_number] = [];
      weekGroups[pick.week_number].push(pick);
    }

    let weeksSurvived = 0;
    for (const weekPicks of Object.values(weekGroups)) {
      const allWins = weekPicks.every(p => p.result === 'win');
      if (allWins) weeksSurvived++;
    }

    const remainingTeams = BIG_TEN_TEAMS.filter(t => !usedTeams.includes(t));
    const doublePlan = doublePickPlan({
      week: currentWeek,
      picksByWeek: Object.fromEntries(Object.entries(weekGroups).map(([w, picks]) => [w, picks.length])),
      doubledWeeks: [
        ...Object.entries(weekGroups).filter(([, picks]) => picks.length >= 2).map(([w]) => Number(w)),
        ...(voidedDoubles.get(user.id) ?? []),
      ],
    });

    // For eliminated players, find the losing picks from their eliminated week
    const eliminationPicks = user.is_eliminated === 1
      ? seasonPicks
          .filter(p => p.week_number === user.eliminated_week && p.result === 'loss')
          .map(p => ({
            week: p.week_number,
            pickedTeamName: p.picked_team === 'home'
              ? normalizeBigTenName(p.home_team) || p.home_team
              : normalizeBigTenName(p.away_team) || p.away_team,
            pickedTeamAbbr: p.picked_team === 'home' ? p.home_abbr : p.away_abbr,
            opponentName: p.picked_team === 'home'
              ? normalizeBigTenName(p.away_team) || p.away_team
              : normalizeBigTenName(p.home_team) || p.home_team,
            opponentAbbr: p.picked_team === 'home' ? p.away_abbr : p.home_abbr,
          }))
      : [];

    return {
      id: user.id,
      username: user.username,
      fullName: req.user.isAdmin ? user.full_name : undefined,
      isAdmin: user.is_admin === 1,
      isEliminated: user.is_eliminated === 1 && !winnerIds.has(user.id),
      eliminatedWeek: user.eliminated_week,
      eliminationPicks,
      isPaid: user.is_paid === 1,
      mustChangePassword: req.user.isAdmin ? user.must_change_password === 1 : undefined,
      weeksSurvived,
      currentWeekPicks: thisWeekPicks,
      hiddenPickCount,
      usedTeams,
      teamHistory,
      remainingTeams,
      teamsRemaining: remainingTeams.length,
      doublePlan,
    };
  });

  // Active players first, ranked by weeks survived. Then eliminated players,
  // ranked by how late they went out (wins can undercount that: a voided week
  // leaves a player with fewer wins than the week they lasted to), then by weeks
  // survived. Ties fall back to name, then id, so the order never depends on
  // sign-up order (localeCompare treats canonically equivalent names as equal).
  leaderboard.sort((a, b) => {
    if (a.isEliminated !== b.isEliminated) return a.isEliminated ? 1 : -1;
    const byOutWeek = a.isEliminated ? (b.eliminatedWeek ?? 0) - (a.eliminatedWeek ?? 0) : 0;
    return (
      byOutWeek ||
      b.weeksSurvived - a.weeksSurvived ||
      a.username.localeCompare(b.username) ||
      (a.username < b.username ? -1 : a.username > b.username ? 1 : 0) ||
      a.id - b.id
    );
  });

  const totalPot = users.length * entryFee;

  res.json({ leaderboard, currentWeek, season: currentSeason, seasonOver: over, totalPot, entryFee });
});

export default router;
