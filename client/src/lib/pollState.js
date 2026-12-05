// State for a view that loads data and then keeps refreshing it.
export const initialPoll = { error: '', loaded: false };

// A refresh worked: any earlier error is cleared (it used to stick forever).
export function pollSucceeded() {
  return { error: '', loaded: true };
}

// A refresh failed: remember the message, but keep `loaded` so the data we
// already have stays on screen.
export function pollFailed(prev, message) {
  return { error: message, loaded: prev.loaded };
}

//   'blocking' - the first load failed: nothing to show but the error
//   'stale'    - a refresh failed but we still hold earlier data: keep showing it
//   'none'     - all good
export function loadView({ error, hasData }) {
  if (!error) return 'none';
  return hasData ? 'stale' : 'blocking';
}

// A 401 means "not signed in"; anything else (offline, a 500) means we don't
// know, and must not be treated as signed out.
export function isSignedOutError(err) {
  return err?.status === 401;
}
