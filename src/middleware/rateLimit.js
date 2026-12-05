// Limits repeated guessing at logins and current-password checks. In memory, which
// is enough for one process; it resets on restart.
//
// An attempt is counted when it STARTS (begin) and refunded if it succeeds, not
// counted after the slow password check finishes. Otherwise a burst of overlapping
// requests would all be admitted before any of them was counted.
const MINUTE = 60 * 1000;

export const DEFAULT_LIMITS = {
  windowMs: 15 * MINUTE,
  perPair: 5,    // one account from one address: a player mistyping, or someone guessing
  perUser: 20,   // one account from anywhere: guessing spread across addresses
  perIp: 50,     // one address, any accounts: guessing many accounts
  maxBuckets: 10_000,
  // 'address' (default): all three limits, the address being the socket's (or, with
  // TRUST_PROXY set, the real client's). 'username': per-account limit only, for a
  // deployment that sits behind a proxy whose client address can't be established.
  by: 'address',
};

const MAX_IDENTITY_LENGTH = 80;

export function createAttemptLimiter({ now = Date.now, limits = {} } = {}) {
  const cfg = { ...DEFAULT_LIMITS, ...Object.fromEntries(Object.entries(limits).filter(([, v]) => v !== undefined)) };

  // key -> { count, resetAt, identity? }. Every window is the same length, so
  // insertion order is also expiry order: expired buckets sit at the front.
  const buckets = new Map();
  // identity -> keys of that account's per-address buckets, so one success can clear them all.
  const pairsByIdentity = new Map();

  function remove(key) {
    const bucket = buckets.get(key);
    if (!bucket) return;
    buckets.delete(key);
    if (bucket.identity) {
      const keys = pairsByIdentity.get(bucket.identity);
      keys?.delete(key);
      if (keys && keys.size === 0) pairsByIdentity.delete(bucket.identity);
    }
  }

  function sweep() {
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt > now()) break;
      remove(key);
    }
  }

  function live(key) {
    const bucket = buckets.get(key);
    if (bucket && bucket.resetAt <= now()) { remove(key); return undefined; }
    return bucket;
  }

  function create(key, pairIdentity) {
    if (buckets.size >= cfg.maxBuckets) {
      sweep();
      // Still full of live buckets (a flood of distinct names): make room by
      // dropping the oldest, so memory and work stay bounded.
      while (buckets.size >= cfg.maxBuckets) remove(buckets.keys().next().value);
    }
    const bucket = { count: 0, resetAt: now() + cfg.windowMs, identity: pairIdentity };
    buckets.set(key, bucket);
    if (pairIdentity) {
      if (!pairsByIdentity.has(pairIdentity)) pairsByIdentity.set(pairIdentity, new Set());
      pairsByIdentity.get(pairIdentity).add(key);
    }
    return bucket;
  }

  // `identity` names who is being guessed at: 'acct:<id>' for a real account, so
  // two accounts that differ only in letter case or padding never share a counter,
  // or 'name:<normalized name>' for one that doesn't exist.
  // Returns { blocked: true, retryAfterSeconds } or { blocked: false, succeed() }.
  function begin(ip, identity) {
    const id = String(identity).trim().toLowerCase().slice(0, MAX_IDENTITY_LENGTH);
    const useAddress = Boolean(ip) && cfg.by !== 'username';
    const specs = [{ key: `user:${id}`, limit: cfg.perUser }];
    if (useAddress) {
      specs.push({ key: `ip:${ip}`, limit: cfg.perIp });
      specs.push({ key: `pair:${id}|${ip}`, limit: cfg.perPair, pair: true });
    }

    let wait = 0;
    for (const { key, limit } of specs) {
      const bucket = live(key);
      if (bucket && bucket.count >= limit) wait = Math.max(wait, bucket.resetAt - now());
    }
    if (wait > 0) return { blocked: true, retryAfterSeconds: Math.ceil(wait / 1000) };

    for (const { key, pair } of specs) {
      (live(key) ?? create(key, pair ? id : undefined)).count += 1;
    }

    return {
      blocked: false,
      // The password was right: forget this account's failures, wherever they came
      // from, and give back this attempt's share of the address-wide budget (which
      // is otherwise kept, so signing in to your own account doesn't reset a
      // guessing budget against others).
      succeed() {
        remove(`user:${id}`);
        for (const key of [...(pairsByIdentity.get(id) ?? [])]) remove(key);
        if (useAddress) {
          const bucket = live(`ip:${ip}`);
          if (bucket && --bucket.count <= 0) remove(`ip:${ip}`);
        }
      },
    };
  }

  return { begin, size: () => buckets.size };
}

// The address to count against: Express's req.ip, which is the socket's address
// unless `trust proxy` is configured, in which case it is the real client's. A
// client-supplied X-Forwarded-For is never believed on its own.
//
// Behind a proxy that isn't configured as trusted, req.ip is the proxy's address
// for every player, so the per-address limits then act on everyone together. Say
// so once, and name the two ways out.
export function createClientIp({ by = DEFAULT_LIMITS.by } = {}) {
  let warned = false;
  return function clientIp(req) {
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded && !req.app.get('trust proxy') && by !== 'username' && !warned) {
      warned = true;
      console.warn(
        `Requests carry X-Forwarded-For ("${forwarded}") but TRUST_PROXY is not set, so login limits ` +
        `are counting the proxy's address (${req.ip}) for every player. Set TRUST_PROXY to the number ` +
        'of proxies in front of the app, or set LOGIN_LIMIT_BY=username to limit per account only.'
      );
    }
    return req.ip;
  };
}
