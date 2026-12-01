'use strict';

const { log } = require('../../logging/logger');

// The route a request matched, as written in the router ("/conversations/messages"), so errors
// group by route; the path the visitor sent goes along without its query string.
function routeOf(req) {
  const pattern = req.route?.path;
  return pattern ? `${req.baseUrl || ''}${pattern}` : null;
}

// The code a visitor may see for a server error: the app's own codes (lower snake case, such as
// provider_unavailable) as before, never Node's or MySQL's internal ones (ERR_INVALID_ARG_TYPE,
// ER_NET_PACKET_TOO_LARGE), which go to the log instead.
function publicCode(error) {
  return typeof error?.code === 'string' && /^[a-z][a-z0-9_]*$/.test(error.code)
    ? error.code
    : 'internal_server_error';
}

function errorHandler(error, req, res, next) {
  if (res.headersSent) return next(error);

  const status = Number.isInteger(error?.status) ? error.status : 500;
  const requestId = req.requestId || null;

  if (status >= 500) {
    // Everything needed to find the fault: the error with its stack, the request it broke and
    // its id (the same id is in the request_events row and in the response). The visitor only
    // gets the id, never internal codes or messages.
    log.error('HTTP_ERROR', error?.message || 'Request failed', {
      requestId,
      method: req.method,
      route: routeOf(req),
      path: req.path,
      status,
      visitorId: req.auth?.visitorId || null,
      error
    });
    return res.status(status).json({ error: publicCode(error), requestId });
  }

  const code = typeof error?.code === 'string' ? error.code : 'request_failed';
  log.debug('HTTP_CLIENT_ERROR', error?.message || 'Request refused', { requestId, method: req.method, path: req.path, status, code });
  return res.status(status).json({ error: code, requestId });
}

module.exports = { errorHandler, publicCode, routeOf };
