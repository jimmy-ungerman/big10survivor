const BASE = import.meta.env.VITE_API_URL || '/api';

async function request(method, path, body) {
  const opts = {
    method,
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
  };
  if (body !== undefined) opts.body = JSON.stringify(body);

  const res = await fetch(`${BASE}${path}`, opts);
  const data = await res.json().catch(() => ({}));

  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export const api = {
  me: () => request('GET', '/auth/me'),
  login: (username, password) => request('POST', '/auth/login', { username, password }),
  logout: () => request('POST', '/auth/logout'),
  register: (username, password, fullName) => request('POST', '/auth/register', { username, password, fullName }),
  // currentPassword is only needed unless the account is on an admin-set temporary password.
  changePassword: (newPassword, currentPassword) => request('POST', '/auth/change-password', { newPassword, currentPassword }),
  registrationStatus: () => request('GET', '/auth/registration-status'),
  getGames: () => request('GET', '/games'),
  getPicks: (week, season) => {
    const qs = week && season ? `?week=${week}&season=${season}` : '';
    return request('GET', `/picks${qs}`);
  },
  submitPick: (gameId, pickedTeam) => request('POST', '/picks', { gameId, pickedTeam }),
  deletePick: (pickId) => request('DELETE', `/picks/${pickId}`),
  getLeaderboard: () => request('GET', '/leaderboard'),
  getMyTeams: (season) => request('GET', `/picks/my-teams?season=${season}`),
  getSchedule: () => request('GET', '/games/schedule'),
  getMySeasonPicks: (season) => request('GET', `/picks/my-season?season=${season}`),
  createUser: ({ username, fullName, tempPassword, isPaid }) =>
    request('POST', '/admin/users', { username, fullName, tempPassword, isPaid }),
  resetUserPassword: (userId, tempPassword) =>
    request('POST', `/admin/users/${userId}/reset-password`, { tempPassword }),
  setUserPaid: (userId, paid) => request('PATCH', `/admin/users/${userId}/paid`, { paid }),
  setUserFullName: (userId, fullName) => request('PATCH', `/admin/users/${userId}/full-name`, { fullName }),
  getMissingPicks: () => request('GET', '/admin/missing-picks'),
  joinSeason: () => request('POST', '/season/join'),
  openSeason: ({ entryFee, closesAt }) => request('POST', '/admin/seasons', { entryFee, closesAt }),
  getNotJoined: () => request('GET', '/admin/not-joined'),
  addToSeason: (userId) => request('POST', `/admin/users/${userId}/join`),
  getSplit: () => request('GET', '/split'),
  castSplitVote: (vote) => request('POST', '/split', { vote }),
  getPlan: (season) => request('GET', `/plan?season=${season}`),
  // userId lets the server refuse a save that would land on a different player's
  // plan (e.g. a queued save finishing after someone else signed in).
  savePlan: (season, planData, userId) => request('PUT', '/plan', { season, planData, userId }),
};
