import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { query } from '../db/index.js';
import { addEntry, getSeasonState, userPayload } from '../services/season.js';

const router = Router();

// An existing account opting in to the current season.
router.post('/join', requireAuth, (req, res) => {
  const season = getSeasonState();
  if (!season.registrationOpen) {
    return res.status(403).json({ error: `Sign-ups for ${season.year} are closed` });
  }

  const user = query('SELECT * FROM users WHERE id = $1', [req.user.userId]).rows[0];
  if (!user) return res.status(404).json({ error: 'User not found' });

  addEntry(user.id, season.year);
  res.json({ user: userPayload(user) });
});

export default router;
