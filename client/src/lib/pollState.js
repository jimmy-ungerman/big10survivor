// How a polling view should render after a load attempt.
//   'blocking' - the first load failed: nothing to show but the error
//   'stale'    - a refresh failed but we still hold earlier data: keep showing it
//   'none'     - all good
// (A failed refresh used to replace good data with a permanent error screen.)
export function loadView({ error, hasData }) {
  if (!error) return 'none';
  return hasData ? 'stale' : 'blocking';
}

// A 401 means "not signed in"; anything else (offline, a 500) means we don't
// know, and must not be treated as signed out.
export function isSignedOutError(err) {
  return err?.status === 401;
}
