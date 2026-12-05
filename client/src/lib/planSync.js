// Decides how the Plan tab loads and syncs its plan, kept free of React so it
// can be tested. The server copy is authoritative (the auto-picker reads it);
// localStorage is only a fallback and a one-time migration source.

// Keeps only { [week]: [teamName, ...] } entries that are well-formed, so a
// corrupt localStorage value can't reach the UI or be uploaded.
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

const isEmpty = plan => Object.keys(plan).length === 0;

// Works out what to show once the server and localStorage have both been read.
//   planData    - what the sheet starts with
//   syncedPlan  - what the server is known to hold (null if we couldn't ask)
//   syncEnabled - whether edits may be uploaded
//
// If the server couldn't be read we must NOT upload anything: our view could be
// stale or empty, and a save replaces the whole plan.
export function resolveInitialPlan({ serverPlan, serverOk, localPlan }) {
  const server = sanitizePlan(serverPlan);
  const local = sanitizePlan(localPlan);

  if (!serverOk) return { planData: local, syncedPlan: null, syncEnabled: false };
  if (!isEmpty(server)) return { planData: server, syncedPlan: server, syncEnabled: true };
  // Server has nothing: adopt a plan made before server sync existed. It is
  // uploaded because it differs from the (empty) synced plan.
  return { planData: local, syncedPlan: {}, syncEnabled: true };
}

// Upload only real changes after the initial load, never the initial state itself.
export function needsSave({ planData, syncedPlan, syncEnabled }) {
  if (!syncEnabled || syncedPlan === null) return false;
  return serializePlan(planData) !== serializePlan(syncedPlan);
}
