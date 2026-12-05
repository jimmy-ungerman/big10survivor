// Counts failed attempts (logins, current-password checks) and refuses further
// tries once a limit is reached, until the window has passed. In memory, which is
// enough for one process; it resets on restart.
const MINUTE = 60 * 1000;

export const DEFAULT_LIMITS = {
  windowMs: 15 * MINUTE,
  perPair: 5,   // one username from one address: a player mistyping, or someone guessing
  perUser: 20,  // one username from anywhere: guessing spread across addresses
  perIp: 50,    // one address, any usernames: guessing many accounts
};

const MAX_BUCKETS = 10_000;

export function createAttemptLimiter({ now = Date.now, limits = {} } = {}) {
  const cfg = { ...DEFAULT_LIMITS, ...limits };
  const buckets = new Map(); // key -> { count, resetAt }

  // `ip` may be null when the real client address isn't known (see clientIp): then
  // only the per-username limit applies, since an address shared by everyone behind
  // a proxy would otherwise lock all players out together.
  function keysFor(ip, name) {
    const lower = String(name).trim().toLowerCase();
    const keys = [{ key: `user:${lower}`, limit: cfg.perUser }];
    if (ip) {
      keys.push({ key: `ip:${ip}`, limit: cfg.perIp });
      keys.push({ key: `pair:${ip}|${lower}`, limit: cfg.perPair });
    }
    return keys;
  }

  function live(key) {
    const bucket = buckets.get(key);
    if (bucket && bucket.resetAt <= now()) { buckets.delete(key); return undefined; }
    return bucket;
  }

  return {
    // { blocked: false } or { blocked: true, retryAfterSeconds }
    check(ip, name) {
      let wait = 0;
      for (const { key, limit } of keysFor(ip, name)) {
        const bucket = live(key);
        if (bucket && bucket.count >= limit) wait = Math.max(wait, bucket.resetAt - now());
      }
      return wait > 0 ? { blocked: true, retryAfterSeconds: Math.ceil(wait / 1000) } : { blocked: false };
    },

    fail(ip, name) {
      if (buckets.size > MAX_BUCKETS) for (const key of buckets.keys()) live(key);
      for (const { key } of keysFor(ip, name)) {
        const bucket = live(key);
        if (bucket) bucket.count += 1;
        else buckets.set(key, { count: 1, resetAt: now() + cfg.windowMs });
      }
    },

    // A correct password clears the counters for that player. The per-address
    // counter is kept, so signing in to an account you do own doesn't reset your
    // guessing budget against others.
    succeed(ip, name) {
      for (const { key } of keysFor(ip, name)) if (!key.startsWith('ip:')) buckets.delete(key);
    },
  };
}

// The address to count against. Express only reports the client's real address
// (rather than the proxy's) when `trust proxy` is configured. If requests arrive
// through a proxy (X-Forwarded-For present) but it isn't, every player would share
// one address, so return null and let the limiter fall back to per-username limits.
export function createClientIp() {
  let warned = false;
  return function clientIp(req) {
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded && !req.app.get('trust proxy')) {
      if (!warned) {
        warned = true;
        console.warn(
          `Requests carry X-Forwarded-For ("${forwarded}") but TRUST_PROXY is not set, so per-address ` +
          'login limits are off (per-username limits still apply). Set TRUST_PROXY to the number of ' +
          'proxies in front of the app.'
        );
      }
      return null;
    }
    return req.ip;
  };
}
