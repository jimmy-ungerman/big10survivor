import { STATUS_CODES } from 'node:http';

// Unknown /api paths get JSON, not the SPA shell or Express's HTML page.
export function notFound(req, res) {
  res.status(404).json({ error: 'Not found' });
}

// The last middleware. Any error thrown in a route lands here and becomes JSON,
// which is what the client's request() helper expects. Server errors are logged
// in full but the message is not sent to the client (it can name tables, paths).
export function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);

  const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
  if (status >= 500) console.error(`${req.method} ${req.originalUrl}:`, err);

  let message = 'Internal server error';
  if (status < 500) {
    if (err.type === 'entity.parse.failed') message = 'Invalid JSON in request body';
    // expose: false marks a message that must stay private (e.g. a filesystem path
    // in a sendFile ENOENT): send the standard reason phrase instead.
    else if (err.expose === false) message = STATUS_CODES[status] || 'Bad request';
    else message = err.message || 'Bad request';
  }
  res.status(status).json({ error: message });
}
