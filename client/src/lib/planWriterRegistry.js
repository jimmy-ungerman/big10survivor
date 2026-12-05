// The one plan writer of this browser session, so a Plan tab that is left and
// reopened (it unmounts whenever you switch tabs) finds the writer it left
// behind: a save still in flight, or a failed draft with its Retry.
//
// A writer belongs to one signed-in player. It is disposed when a different
// player (or season) takes over, and on sign-out.
let entry = null; // { userId, season, writer }

export function register(userId, season, writer) {
  if (entry && entry.writer !== writer) entry.writer.dispose();
  entry = { userId, season, writer };
}

// The retained writer for this player and season, if it holds a failed draft.
export function failedWriterFor(userId, season) {
  if (!entry || entry.userId !== userId || entry.season !== season) return null;
  return entry.writer.isFailed() ? entry.writer : null;
}

// Another player is now signed in: stop the previous player's writer right away,
// so a save queued behind one still in flight is never sent under this session.
export function forgetOthers(userId) {
  if (entry && entry.userId !== userId) {
    entry.writer.dispose();
    entry = null;
  }
}

export function idle() {
  return entry ? entry.writer.idle() : Promise.resolve();
}

export function disposeAll() {
  entry?.writer.dispose();
  entry = null;
}
