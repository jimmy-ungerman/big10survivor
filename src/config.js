// The survivor pool runs across the 13-week regular season.
export const REGULAR_SEASON_WEEKS = 13;

// These two only seed the first season row (see migrateToSeasons in db/index.js).
// Later seasons get their entry fee and sign-up deadline from the Admin tab.

// Buy-in per player, in dollars.
export const ENTRY_FEE = Number(process.env.ENTRY_FEE) || 25;

// Default: Saturday Sept 5, 2026 at 11:00 AM Eastern (EDT, UTC-4).
export const REGISTRATION_CLOSES_AT = new Date(
  process.env.REGISTRATION_CLOSES_AT || '2026-09-05T11:00:00-04:00'
);
