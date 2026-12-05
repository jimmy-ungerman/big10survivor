import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { query, transaction } from '../db/index.js';
import { parsePlan } from '../services/planValidation.js';

const router = Router();

// Planned-but-not-locked picks from the Plan tab — synced up from
// localStorage so jobs/autoPicker.js can see them server-side and submit
// them as real picks once their week goes live (see planned_picks in
// schema.sql). Shape matches what PlanningSheet.jsx already keeps in
// localStorage: { [weekNumber]: [teamName, ...] }.
router.get('/', requireAuth, (req, res) => {
  const { season } = req.query;
  if (!season) return res.status(400).json({ error: 'season required' });

  const { rows } = query(
    'SELECT week_number, team_name FROM planned_picks WHERE user_id = $1 AND season = $2 ORDER BY id',
    [req.user.userId, season]
  );

  const planData = {};
  for (const row of rows) {
    const key = String(row.week_number);
    if (!planData[key]) planData[key] = [];
    planData[key].push(row.team_name);
  }

  res.json({ planData });
});

// Replaces the player's entire plan for a season in one shot — mirrors how
// the client treats planData as one blob.
router.put('/', requireAuth, (req, res) => {
  const { season, planData, userId: claimedUserId } = req.body ?? {};
  const userId = req.user.userId;

  // The plan is replaced wholesale, so a save made for one player must never be
  // applied under another's session (a queued save can outlive a sign-out).
  if (claimedUserId !== undefined && Number(claimedUserId) !== userId) {
    return res.status(409).json({ error: 'That plan belongs to a different signed-in player' });
  }

  if (!Number.isInteger(season)) {
    return res.status(400).json({ error: 'season (a year) and planData required' });
  }
  const plan = parsePlan(planData);
  if (plan.error) return res.status(400).json({ error: plan.error });

  // One unit: the old plan is only removed if the new one is stored.
  transaction(() => {
    query('DELETE FROM planned_picks WHERE user_id = $1 AND season = $2', [userId, season]);
    for (const [week, team] of plan.entries) {
      query(
        'INSERT INTO planned_picks (user_id, season, week_number, team_name) VALUES ($1, $2, $3, $4)',
        [userId, season, week, team]
      );
    }
  });

  res.json({ ok: true });
});

export default router;
