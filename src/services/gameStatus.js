// Game statuses stored in games.status:
//   scheduled | in_progress | complete | postponed | cancelled
//
// A postponed or cancelled game must not hold the pool on its week, or one
// bad game would freeze everyone (the week only advances once nothing is open).
// SQL fragment: games that can still affect "what week is it".
export const OPEN_GAME_SQL = "status NOT IN ('complete', 'postponed', 'cancelled')";

export function isDeadGame(status) {
  return status === 'postponed' || status === 'cancelled';
}
