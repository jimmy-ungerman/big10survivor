// Plan-tab sync logic, kept free of React so it can be tested. The server copy
// is the only source of truth (the auto-picker reads it); there is deliberately
// no localStorage copy, which could leak between accounts on a shared browser
// and resurrect plans cleared elsewhere.

// Keeps only { [week]: [teamName, ...] } entries that are well-formed.
export function sanitizePlan(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out = {};
  for (const [week, teams] of Object.entries(value)) {
    if (!Array.isArray(teams)) continue;
    const kept = teams.filter(t => typeof t === 'string' && t);
    if (kept.length) out[week] = kept;
  }
  return out;
}

// Canonical string, so equal plans compare equal whatever their key order.
export function serializePlan(plan) {
  const clean = sanitizePlan(plan);
  return JSON.stringify(Object.keys(clean).sort().map(week => [week, clean[week]]));
}

// A GET /plan response only counts if it really holds a plan object. The API
// client turns an unreadable body into {}, which must not look like "no plan".
export function isPlanResponse(planData) {
  return planData !== null && typeof planData === 'object' && !Array.isArray(planData);
}

// Uploads the plan one write at a time. Every save replaces the whole server
// plan, so overlapping requests could land out of order, and an edit that
// reverts an in-flight one (add a team, then remove it) must still be sent.
//
//   save(plan)  -> Promise; rejecting marks the writer 'failed'
//   acknowledged -> the plan the server is known to hold
//   onStatus(s)  -> 'saving' | 'failed' | 'idle'
export function createPlanWriter({ save, acknowledged = {}, onStatus = () => {} }) {
  let acked = sanitizePlan(acknowledged);
  // After a failed save the server may or may not have applied it (the response
  // can be lost), so what it holds is unknown. Until a save succeeds, the latest
  // plan is always sent, even if it equals the last plan we knew it had.
  let ackedKnown = true;
  let latest = acked;
  let failed = false;
  let disposed = false;
  let notify = onStatus;

  // `busy` is set and cleared synchronously around the loop. Tracking it with a
  // promise's lifetime instead left a window, after the loop had finished but
  // before the promise settled, in which a new submit saw "running" and its edit
  // was never sent.
  let busy = false;
  let current = Promise.resolve();

  const same = (a, b) => serializePlan(a) === serializePlan(b);
  const pending = () => !ackedKnown || !same(latest, acked);

  async function drain() {
    busy = true;
    try {
      while (!disposed && !failed && pending()) {
        const sent = latest;
        notify('saving');
        try {
          await save(sent);
          acked = sent;
          ackedKnown = true;
        } catch {
          failed = true;
          ackedKnown = false;
        }
      }
    } finally {
      busy = false;
    }
    if (!disposed) notify(failed ? 'failed' : 'idle');
  }

  function start() {
    if (disposed) return Promise.resolve();
    if (busy) return current; // the loop re-reads `latest` after each save
    current = drain();
    return current;
  }

  return {
    // The user's latest desired plan. Sent only if it differs from what the
    // server holds once any in-flight save has been acknowledged.
    submit(plan) {
      if (disposed) return Promise.resolve();
      latest = sanitizePlan(plan);
      failed = false;
      return start();
    },
    retry() {
      failed = false;
      return start();
    },
    // A change that isn't a user edit (e.g. hiding picks whose games locked)
    // shouldn't cause an upload by itself: if nothing was pending, just treat
    // the cleaned plan as the baseline. It reaches the server with the next real edit.
    rebase(prev, next) {
      if (!busy && ackedKnown && same(prev, acked)) {
        acked = sanitizePlan(next);
        latest = acked;
      }
    },
    isFailed: () => failed,
    // The plan the player last asked for (what a failed save was trying to store).
    draft: () => latest,
    // Lets a remounted sheet receive status updates from a writer it inherited.
    setOnStatus(fn) { notify = fn; },
    // Stops sending: used when the signed-in player changes. A request already
    // on the wire can't be recalled, but nothing queued behind it is sent.
    dispose() {
      disposed = true;
      latest = acked;
    },
    // Resolves once every queued save has finished.
    idle: () => (busy ? current : Promise.resolve()),
  };
}
