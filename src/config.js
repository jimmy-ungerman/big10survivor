// The survivor pool runs across the 13-week regular season.
export const REGULAR_SEASON_WEEKS = 13;

// These two only seed the first season row (see migrateToSeasons in db/index.js).
// Later seasons get their entry fee and sign-up deadline from the Admin tab.

// Buy-in per player, in dollars.
// 0 is a valid (free) pool; only an unset, blank, negative or non-numeric value falls back to 25.
export function parseEntryFee(raw) {
  if (raw === undefined || raw.trim() === '') return 25;
  const fee = Number(raw);
  return Number.isFinite(fee) && fee >= 0 ? fee : 25;
}
export const ENTRY_FEE = parseEntryFee(process.env.ENTRY_FEE);

// Default: Saturday Sept 5, 2026 at 11:00 AM Eastern (EDT, UTC-4).
export const REGISTRATION_CLOSES_AT = new Date(
  process.env.REGISTRATION_CLOSES_AT || '2026-09-05T11:00:00-04:00'
);

// The dev fallback exists only so `npm run dev` works without a .env file.
export const DEV_JWT_SECRET = 'dev-secret-change-me';

// Production must supply its own secret: a missing or default one would let
// anyone sign a token for any user, admin included.
export function resolveJwtSecret(env = process.env) {
  const secret = env.JWT_SECRET;
  if (env.NODE_ENV === 'production' && (!secret || secret === DEV_JWT_SECRET)) {
    throw new Error(
      'JWT_SECRET must be set to a private value in production (e.g. `openssl rand -hex 32`).'
    );
  }
  return secret || DEV_JWT_SECRET;
}

export const JWT_SECRET = resolveJwtSecret();
