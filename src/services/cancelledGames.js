import { query, transaction } from '../db/index.js';

// A cancelled game will never be played, so a pick on it can never resolve.
// Remove those picks (freeing the team again) and keep a record in
// voided_picks, so the player isn't eliminated for "not picking" that week and
// can be told what happened. Safe to run repeatedly.
export function voidPicksOnCancelledGames() {
  const { rows } = query(
    `SELECT p.id, p.user_id, p.game_id, p.season, p.week_number, p.picked_team
     FROM picks p JOIN games g ON g.id = p.game_id
     WHERE g.status = 'cancelled'`
  );

  // Recording a pick as voided and removing it happen together, or not at all.
  transaction(() => {
    // Whether each week was a double has to be read before the first delete.
    const doubled = new Set(query(
      `SELECT user_id || ':' || season || ':' || week_number AS k FROM picks
       GROUP BY user_id, season, week_number HAVING COUNT(*) >= 2`
    ).rows.map(r => r.k));
    for (const p of rows) {
      query(
        `INSERT OR IGNORE INTO voided_picks (user_id, game_id, season, week_number, picked_team, was_double)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [p.user_id, p.game_id, p.season, p.week_number, p.picked_team,
         doubled.has(`${p.user_id}:${p.season}:${p.week_number}`) ? 1 : 0]
      );
      query('DELETE FROM picks WHERE id = $1', [p.id]);
    }
  });
  for (const p of rows) {
    console.log(`Voided pick for user ${p.user_id} (week ${p.week_number}): game ${p.game_id} was cancelled`);
  }
  return rows.length;
}

// Whether any of the player's picks that week were voided.
export function hasVoidedPick(userId, season, week) {
  return query(
    'SELECT 1 FROM voided_picks WHERE user_id = $1 AND season = $2 AND week_number = $3 LIMIT 1',
    [userId, season, week]
  ).rows.length > 0;
}
