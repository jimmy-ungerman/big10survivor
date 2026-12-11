import axios from 'axios';
import { REGULAR_SEASON_WEEKS } from '../config.js';
import { BIG_TEN_TEAMS, isBigTenTeam, normalizeBigTenName } from '../../shared/bigTenTeams.js';
import { espnRequests, espnDuration } from './metricsRegistry.js';

const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard';
const BIG_TEN_GROUP_ID = '5';
// The one ESPN endpoint this app calls; doubles as the `target` metric label (not
// `endpoint`: the ServiceMonitor stamps its own `endpoint` on every series, which would
// push the app's value to `exported_endpoint`).
const ESPN_ENDPOINT = 'scoreboard';

export { BIG_TEN_TEAMS, isBigTenTeam, normalizeBigTenName };

// ESPN's type.state is 'pre' | 'in' | 'post', which holds for every in-game
// status (halftime, end of quarter, delays) — unlike type.name, which only
// STATUS_IN_PROGRESS matches. A game that ended without being played ('post'
// but not completed) is postponed unless ESPN says it was cancelled outright.
export function parseStatus(espnStatus) {
  const type = espnStatus?.type;
  if (!type) return 'scheduled';
  if (type.name === 'STATUS_CANCELED' || type.name === 'STATUS_CANCELLED') return 'cancelled';
  if (type.name === 'STATUS_POSTPONED') return 'postponed';
  if (type.state === 'in') return 'in_progress';
  if (type.state === 'post') return type.completed ? 'complete' : 'postponed';
  // No state field: fall back to the two names we have always matched.
  if (type.name === 'STATUS_FINAL') return 'complete';
  if (type.name === 'STATUS_IN_PROGRESS') return 'in_progress';
  return 'scheduled';
}

// ESPN's curatedRank tracks the AP Poll all season (confirmed against psuParlay's
// verification: it doesn't switch to CFP committee rankings once those start in
// November). 99 is the "unranked" sentinel.
function parseRank(competitor) {
  const rank = competitor?.curatedRank?.current;
  return rank && rank !== 99 ? rank : null;
}

export function parseEvents(events) {
  const results = [];
  for (const event of events) {
    const competition = event.competitions?.[0];
    if (!competition) continue;

    const competitors = competition.competitors || [];
    const home = competitors.find(c => c.homeAway === 'home');
    const away = competitors.find(c => c.homeAway === 'away');
    if (!home || !away) continue;

    const status = parseStatus(event.status);
    const hasScore = status === 'in_progress' || status === 'complete';
    const homeScore = hasScore ? parseInt(home.score, 10) || 0 : null;
    const awayScore = hasScore ? parseInt(away.score, 10) || 0 : null;

    results.push({
      espnId: event.id,
      homeTeam: home.team.displayName || home.team.name,
      awayTeam: away.team.displayName || away.team.name,
      homeAbbr: home.team.abbreviation,
      awayAbbr: away.team.abbreviation,
      homeRank: parseRank(home),
      awayRank: parseRank(away),
      commenceTime: event.date,
      status,
      homeScore,
      awayScore,
    });
  }
  return results;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// ESPN answered 200 but the body isn't a scoreboard (an error object, an HTML page).
// Distinct from an unreachable ESPN: the service is up, so one bad week says
// nothing about the others.
class InvalidScoreboardError extends Error {
  kind = 'invalid-body';
}

// A network error, a 429 or a 5xx may pass on a second try; a 404 will not.
const isRetryable = err => !err.response || err.response.status >= 500 || err.response.status === 429;

// Returns { events, ok, status, kind }. `kind` says why a failed week failed:
// 'invalid-body' (200 but not a scoreboard), 'http' (an error status) or
// 'network' (no response). `ok: false` means ESPN could not be read, which is not
// the same as a week with no games, so callers can tell the difference. Tries
// twice for transient errors and always logs why it gave up.
// `http` and `retryDelayMs` are injectable for tests.
//
// Every ESPN call goes through here, so request count, errors and latency are
// recorded where the calls are made (not probed). Each attempt is counted —
// retries are real requests — and `outcome` is ok only when ESPN returned a
// usable scoreboard: a 200 that isn't one counts as error, the same verdict
// fetchWeek gives its callers. The timer stops before any retry backoff, so
// latency is the request alone.
export async function fetchWeek(year, week, { http = (url, opts) => axios.get(url, opts), retryDelayMs = 500 } = {}) {
  const url = `${ESPN_BASE}?dates=${year}&week=${week}&seasontype=2&groups=${BIG_TEN_GROUP_ID}&limit=100`;
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const endTimer = espnDuration.startTimer({ target: ESPN_ENDPOINT });
    try {
      const { data } = await http(url, { timeout: 10000 });
      // A 200 that isn't a scoreboard (an error object, an HTML page) must not
      // pass as "a week with no games". ESPN sends `events: []` for empty weeks.
      if (!Array.isArray(data?.events)) throw new InvalidScoreboardError('Invalid ESPN scoreboard response: expected an events array');
      espnRequests.inc({ target: ESPN_ENDPOINT, outcome: 'ok' });
      endTimer();
      return { events: data.events, ok: true };
    } catch (err) {
      espnRequests.inc({ target: ESPN_ENDPOINT, outcome: 'error' });
      endTimer();
      lastError = err;
      if (attempt === 1 && isRetryable(err)) await sleep(retryDelayMs);
      else break;
    }
  }
  console.warn(`ESPN: could not load ${year} week ${week}: ${lastError?.message ?? lastError}`);
  const status = lastError?.response?.status;
  const kind = lastError?.kind ?? (status ? 'http' : 'network');
  return { events: [], ok: false, status, kind };
}

export async function getFullSchedule(year, maxWeek = REGULAR_SEASON_WEEKS, fetchOptions) {
  const weekPromises = Array.from({ length: maxWeek }, (_, i) => fetchWeek(year, i + 1, fetchOptions));
  const allWeeks = await Promise.all(weekPromises);

  const schedule = {};
  const failedWeeks = [];
  for (let i = 0; i < allWeeks.length; i++) {
    const week = i + 1;
    const { events, ok } = allWeeks[i];
    if (!ok) failedWeeks.push(week);
    if (!events.length) continue;
    const parsed = parseEvents(events);
    const bigTenGames = parsed.filter(g => isBigTenTeam(g.homeTeam) || isBigTenTeam(g.awayTeam));
    if (bigTenGames.length > 0) {
      schedule[week] = bigTenGames;
    }
  }

  return { season: year, schedule, failedWeeks };
}

// Every week ESPN might list a game under, used when the caller doesn't know which.
const ALL_WEEKS = Array.from({ length: 15 }, (_, i) => i + 1);

// `weeks` limits the lookup to the weeks the games are in; the other options go to fetchWeek.
export async function fetchLiveScores(espnIds, year, { weeks = ALL_WEEKS, ...fetchOptions } = {}) {
  if (!espnIds || espnIds.length === 0) return [];

  const wanted = new Set(espnIds);
  const results = [];
  // Walk the weeks until all of the IDs are found
  for (const week of weeks) {
    const { events, ok, status, kind } = await fetchWeek(year, week, fetchOptions);
    if (!ok) {
      // One week's URL missing, or one week's body unusable, doesn't mean the
      // rest are: keep going.
      if (status === 404 || kind === 'invalid-body') continue;
      // ESPN is unreachable: stop rather than wait out 15 more timeouts, and try again next tick.
      break;
    }
    for (const event of events) {
      if (wanted.has(event.id)) {
        const parsed = parseEvents([event]);
        if (parsed.length) results.push(parsed[0]);
      }
    }
    if (results.length === wanted.size) break;
  }

  return results;
}
