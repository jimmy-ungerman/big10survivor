import { httpRequests, httpDuration } from '../services/metricsRegistry.js';

// Records one counter increment and one histogram observation per request on
// the main app (the metrics port is a separate app with no middleware, so
// /metrics is never counted here). Registered in app.js before the routes.

// Health probes and the image's healthcheck are infrastructure noise, not
// traffic. /api/health is the same kind of liveness answer as /healthz, so it
// is skipped too. Matched on the route pattern, so /healthz/ and /HEALTHZ (which
// Express routes to the same handler) are skipped as well.
const PROBE_ROUTES = new Set(['/healthz', '/readyz', '/api/health']);

// The matched route pattern, e.g. /api/picks/:pickId — never the raw URL, so
// a scanner hitting random paths can't create unbounded series. req.route.path
// is the path within a mounted router, so the full pattern is
// req.baseUrl + req.route.path. Requests with no concrete route fold into one
// of three fixed labels so page loads don't hide scanner noise:
//   spa        the SPA fallback (its only wildcard path is /*splat)
//   static     a success with no route: a file express.static served, or a CORS
//              preflight (the cors middleware answers it before routing). The
//              SPA and API are same-origin in production, so this is static
//              files in practice; a preflight is still told apart by method.
//   unmatched  everything else: the /api 404 middleware, unknown paths, and
//              requests a middleware rejects before routing (a malformed JSON
//              body is a 400 here, not on its route)
function routeLabel(req, status) {
  const path = req.route?.path;
  if (path?.includes('*') || path?.includes('{')) return 'spa';
  if (path) return (req.baseUrl ?? '') + path;
  return status < 400 ? 'static' : 'unmatched';
}

// Node's HTTP parser passes arbitrary method tokens through (PROPFIND, MKCOL,
// ...), so req.method is allow-listed: anything outside the standard set folds
// into OTHER, keeping the method dimension bounded like the route one.
const KNOWN_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']);
const methodLabel = method => (KNOWN_METHODS.has(method) ? method : 'OTHER');

export function httpMetrics(req, res, next) {
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const route = routeLabel(req, res.statusCode);
    if (PROBE_ROUTES.has(route)) return;
    const method = methodLabel(req.method);
    httpRequests.inc({ method, route, status: String(res.statusCode) });
    httpDuration.observe({ method, route }, Number(process.hrtime.bigint() - start) / 1e9);
  });
  next();
}
