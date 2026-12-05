import { REGULAR_SEASON_WEEKS } from '../config.js';
import { BIG_TEN_TEAMS } from '../../shared/bigTenTeams.js';

// Checks a plan from the client, { [week]: [teamName, ...] }, before anything is
// stored. The whole plan replaces the stored one, so a request that is partly bad is
// refused outright rather than half applied. Returns { entries: [[week, team], ...] }
// or { error }.
export function parsePlan(planData) {
  if (planData === null || typeof planData !== 'object' || Array.isArray(planData)) {
    return { error: 'planData must be an object of weeks to teams' };
  }

  const entries = [];
  const seen = new Set();
  for (const [key, teams] of Object.entries(planData)) {
    const week = Number(key);
    if (!/^\d+$/.test(key) || !Number.isInteger(week) || week < 1 || week > REGULAR_SEASON_WEEKS) {
      return { error: `"${key}" is not a week between 1 and ${REGULAR_SEASON_WEEKS}` };
    }
    if (!Array.isArray(teams)) return { error: `Week ${week} must be a list of teams` };
    if (!/^\d+$/.test(key) || String(week) !== key || !Number.isInteger(week) || week < 1 || week > REGULAR_SEASON_WEEKS) {
      return { error: `"${key}" is not a week between 1 and ${REGULAR_SEASON_WEEKS}` };
    }
    if (!Array.isArray(teams)) return { error: `Week ${week} must be a list of teams` };
    if (teams.length > 2) return { error: `Week ${week} has more than 2 teams` };

    for (const team of teams) {
      if (typeof team !== 'string' || !BIG_TEN_TEAMS.includes(team)) {
        return { error: `${typeof team === 'string' ? `"${team}"` : 'A team'} is not a Big Ten team` };
      }
      if (seen.has(team)) return { error: `${team} is planned more than once` };
      seen.add(team);
      entries.push([week, team]);
    }
  }
  return { entries };
}
