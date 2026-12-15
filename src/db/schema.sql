-- is_eliminated, eliminated_week and is_paid on users are legacy: season status
-- now lives in season_entries. They are only read once, by the migration.
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  full_name TEXT,
  is_admin INTEGER DEFAULT 0,
  is_eliminated INTEGER DEFAULT 0,
  eliminated_week INTEGER,
  is_paid INTEGER DEFAULT 0,
  must_change_password INTEGER DEFAULT 0,
  token_version INTEGER NOT NULL DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS games (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  espn_id TEXT UNIQUE NOT NULL,
  home_team TEXT NOT NULL,
  away_team TEXT NOT NULL,
  home_abbr TEXT NOT NULL,
  away_abbr TEXT NOT NULL,
  week_number INTEGER NOT NULL,
  season INTEGER NOT NULL,
  commence_time TEXT NOT NULL,
  status TEXT DEFAULT 'scheduled',
  home_score INTEGER,
  away_score INTEGER,
  home_rank INTEGER,
  away_rank INTEGER,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Scoped by week_number (not just season) so a vote only applies to the week
-- it was cast in — once the active week advances, players must vote again.
CREATE TABLE IF NOT EXISTS split_votes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  season INTEGER NOT NULL,
  week_number INTEGER NOT NULL,
  vote INTEGER NOT NULL DEFAULT 0,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(user_id, season, week_number)
);

-- A player's planned-but-not-yet-locked picks (the Plan tab), synced up from
-- localStorage. The auto-picker cron (src/jobs/autoPicker.js) converts these
-- into real picks once the game's week goes live and hasn't kicked off yet.
CREATE TABLE IF NOT EXISTS planned_picks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  season INTEGER NOT NULL,
  week_number INTEGER NOT NULL,
  team_name TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(user_id, season, team_name)
);

CREATE TABLE IF NOT EXISTS picks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  game_id INTEGER NOT NULL REFERENCES games(id),
  week_number INTEGER NOT NULL,
  season INTEGER NOT NULL,
  picked_team TEXT NOT NULL CHECK(picked_team IN ('home', 'away')),
  result TEXT DEFAULT 'pending' CHECK(result IN ('pending', 'win', 'loss')),
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(user_id, game_id)
);

-- Picks removed because their game was cancelled (see services/cancelledGames.js).
-- Kept so the player isn't eliminated for missing that week and can be told why.
CREATE TABLE IF NOT EXISTS voided_picks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  game_id INTEGER NOT NULL REFERENCES games(id),
  season INTEGER NOT NULL,
  week_number INTEGER NOT NULL,
  picked_team TEXT NOT NULL CHECK(picked_team IN ('home', 'away')),
  voided_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  -- 1 if the player held two picks that week when this one was voided: the week
  -- still counts toward the 5-double cap. A single pick voided and replaced doesn't.
  was_double INTEGER NOT NULL DEFAULT 0,
  UNIQUE(user_id, game_id)
);

-- One row per season the pool has run. The newest year is the current season;
-- an admin adds the next one when sign-ups should open.
CREATE TABLE IF NOT EXISTS seasons (
  year INTEGER PRIMARY KEY,
  entry_fee REAL NOT NULL,
  registration_closes_at TEXT NOT NULL,
  opened_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Who is playing in which season. Having a row means you're in.
CREATE TABLE IF NOT EXISTS season_entries (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  season INTEGER NOT NULL REFERENCES seasons(year),
  is_paid INTEGER NOT NULL DEFAULT 0,
  is_eliminated INTEGER NOT NULL DEFAULT 0,
  eliminated_week INTEGER,
  joined_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, season)
);

-- Indexes for the lookups the app runs on every request or poll. The UNIQUE
-- constraints above only help lookups that start with their first column
-- (picks by user, planned picks by user); these cover the rest.
CREATE INDEX IF NOT EXISTS idx_games_season_week ON games(season, week_number);
CREATE INDEX IF NOT EXISTS idx_picks_season_week ON picks(season, week_number);
CREATE INDEX IF NOT EXISTS idx_picks_user_season ON picks(user_id, season);
CREATE INDEX IF NOT EXISTS idx_picks_game ON picks(game_id);
CREATE INDEX IF NOT EXISTS idx_planned_picks_season_week ON planned_picks(season, week_number);
CREATE INDEX IF NOT EXISTS idx_season_entries_season ON season_entries(season);
