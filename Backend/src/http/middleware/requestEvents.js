'use strict';

const { extractRequestContext } = require('../requestContext/cloudflare');
const { createUuidV7 } = require('../../shared/ids');
const { log } = require('../../logging/logger');

// Every request gets an id first: it is the public_id of its request_events row, it goes back to
// the browser as X-Request-Id, and every log line written while serving the request carries it,
// so a visitor's "it failed" leads to the exact row and log lines. Writing the row may fail
// without failing the request; the failure is logged with the request id, the step (begin or
// finish), the MySQL code and its message, which names the column.
function createRequestEventMiddleware(repository, cloudflareConfig) {
  return async function requestEvents(req, res, next) {
    if (req.method === 'OPTIONS' || req.path === '/healthz') return next();

    const startedAt = process.hrtime.bigint();
    const receivedUnixMs = Date.now();
    const requestId = createUuidV7();
    req.requestId = requestId.text;
    req.log = log.child({ requestId: requestId.text });
    res.setHeader('X-Request-Id', requestId.text);
    req.requestContext = extractRequestContext(req, cloudflareConfig, startedAt);
    req.requestEventId = null;

    try {
      const started = await repository.begin(req.requestContext, receivedUnixMs, requestId);
      req.requestEventId = started.id;
      req.requestEventPublicId = started.publicId;
      if (started.adjustments?.length) {
        req.log.warn('REQUEST_EVENT_VALUES_ADJUSTED', 'Request values were fixed to fit their columns', {
          step: 'begin',
          method: req.method,
          path: req.path,
          adjustments: started.adjustments
        });
      }
    } catch (error) {
      logWriteFailure(req, 'begin', error);
    }

    let recorded = false;
    const record = () => {
      if (recorded) return;
      recorded = true;
      if (!req.requestEventId) return;
      const context = extractRequestContext(req, cloudflareConfig, startedAt);
      context.values.received_unix_ms = receivedUnixMs;
      repository.finish(req.requestEventId, context, req.auth)
        .then(done => {
          if (done?.adjustments?.length) {
            req.log.warn('REQUEST_EVENT_VALUES_ADJUSTED', 'Response values were fixed to fit their columns', {
              step: 'finish',
              adjustments: done.adjustments
            });
          }
        })
        .catch(error => logWriteFailure(req, 'finish', error));
    };

    res.once('finish', record);
    res.once('close', record);
    return next();
  };
}

function logWriteFailure(req, step, error) {
  const fields = {
    step,
    method: req.method,
    path: req.path,
    requestEventId: req.requestEventId || null,
    error
  };
  if (error?.code === 'REQUEST_EVENT_SKIPPED') {
    req.log.warn('REQUEST_EVENT_SKIPPED', 'Request event not written: a required column got no value it can hold', {
      ...fields,
      blocked: error.blocked
    });
    return;
  }
  req.log.error('REQUEST_EVENT_WRITE_FAILED', 'Request event could not be written', fields);
}

module.exports = { createRequestEventMiddleware };
