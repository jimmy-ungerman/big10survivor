import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { query } from '../db/index.js';
import { getCurrentWeek } from '../services/schedule.js';
import { getEntry, getSeasonState } from '../services/season.js';

const router = Router();

router.get('/', requireAuth, (req, res) => {
  const userId = req.user.userId;

  const { year: season, entryFee, over } = getSeasonState();
  if (over) return res.json({ enabled: false, totalPlayers: 0, aliveCount: 0 });
  const week = getCurrentWeek(season);

  // Total players and alive players (admins are real paying/playing
  // participants here — open registration just makes whoever signed up
  // first the admin — so they must count toward the pot, the alive
  // count, and voting eligibility, same as leaderboard.js's totalPot.)
  const { rows: allUsers } = query(
    'SELECT user_id AS id, is_eliminated FROM season_entries WHERE season = $1',
    [season]
  );
  const totalPlayers = allUsers.length;
  const alivePlayers = allUsers.filter(u => u.is_eliminated === 0);
  const aliveCount = alivePlayers.length;
  const aliveIds = new Set(alivePlayers.map(u => u.id));

  // Votes reset each week — only this week's votes count.
  const { rows: votes } = query(
    'SELECT user_id, vote FROM split_votes WHERE season = $1 AND week_number = $2',
    [season, week]
  );

  // Only count votes from currently alive players
  const aliveVotes = votes.filter(v => aliveIds.has(v.user_id));
  const yesVotes = aliveVotes.filter(v => v.vote === 1).length;
  const myVote = votes.find(v => v.user_id === userId);

  const totalPot = totalPlayers * entryFee;
  const splitAmount = aliveCount > 0 ? Math.floor((totalPot / aliveCount) * 100) / 100 : 0;
  const consensus = aliveCount > 0 && yesVotes === aliveCount;

  res.json({
    season,
    week,
    entryFee,
    totalPlayers,
    aliveCount,
    totalPot,
    splitAmount,
    yesVotes,
    consensus,
    myVote: myVote ? myVote.vote === 1 : null,
  });
});

router.post('/', requireAuth, (req, res) => {
  const userId = req.user.userId;
  const { vote } = req.body;

  if (typeof vote !== 'boolean') {
    return res.status(400).json({ error: 'vote must be a boolean' });
  }

  const { year: season, over } = getSeasonState();
  if (over) return res.status(400).json({ error: 'No active season' });

  // Must be playing and alive to vote
  const entry = getEntry(userId, season);
  if (!entry) return res.status(400).json({ error: `You haven't joined the ${season} pool` });
  if (entry.is_eliminated) {
    return res.status(400).json({ error: 'Eliminated players cannot vote' });
  }
  const week = getCurrentWeek(season);

  query(
    `INSERT INTO split_votes (user_id, season, week_number, vote, updated_at)
     VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
     ON CONFLICT(user_id, season, week_number) DO UPDATE SET vote = $4, updated_at = CURRENT_TIMESTAMP`,
    [userId, season, week, vote ? 1 : 0]
  );

  res.json({ ok: true, vote });
});

export default router;
