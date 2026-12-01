'use strict';

// Structured logging (src/logging/logger.js), the error handler and the database transaction.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const { createLogger, sanitize, serializeError } = require('../../src/logging/logger');
const { errorHandler, publicCode } = require('../../src/http/middleware/errorHandler');
const { DatabaseClient, retryPauseMs } = require('../../src/database/client');

function capture(options = {}) {
  const lines = [];
  const logger = createLogger({ level: 'debug', ...options, write: (level, line) => lines.push({ level, line }), now: () => new Date('2026-12-01T12:00:00Z') });
  return { logger, lines, records: () => lines.map(entry => JSON.parse(entry.line)) };
}

test('a log line is one JSON object with time, level, event, message, bindings and fields', () => {
  const { logger, records } = capture();
  logger.child({ requestId: 'r-1' }).warn('SOMETHING', 'It happened', { count: 3 });
  assert.deepEqual(records(), [{ time: '2026-12-01T12:00:00.000Z', level: 'warn', event: 'SOMETHING', msg: 'It happened', requestId: 'r-1', count: 3 }]);
});

test('lines below the level are not written', () => {
  const { logger, lines } = capture({ level: 'warn' });
  logger.info('QUIET', 'not written');
  logger.error('LOUD', 'written', { n: 1 });
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0].line).event, 'LOUD');
});

test('LOG_STREAM=stderr sends info lines to stderr, so a script\'s standard output stays data', () => {
  const written = { stdout: [], stderr: [] };
  const original = { stdout: process.stdout.write, stderr: process.stderr.write, stream: process.env.LOG_STREAM };
  process.stdout.write = (line) => { written.stdout.push(String(line)); return true; };
  process.stderr.write = (line) => { written.stderr.push(String(line)); return true; };
  try {
    const logger = createLogger({ level: 'info' });
    logger.info('BEFORE', 'to stdout');
    process.env.LOG_STREAM = 'stderr';
    logger.info('AFTER', 'to stderr');
  } finally {
    process.stdout.write = original.stdout;
    process.stderr.write = original.stderr;
    if (original.stream === undefined) delete process.env.LOG_STREAM; else process.env.LOG_STREAM = original.stream;
  }
  assert.ok(written.stdout.some(line => line.includes('"BEFORE"')));
  assert.ok(written.stderr.some(line => line.includes('"AFTER"')));
  assert.ok(!written.stdout.some(line => line.includes('"AFTER"')));
});

test('credentials are redacted at any depth and long values are cut', () => {
  const clean = sanitize({
    password: 'x', apiKey: 'k', nested: { authorization: 'Bearer t', ok: 'yes', cookieHeader: 'c' },
    big: 'y'.repeat(5000), bytes: Buffer.alloc(16), list: Array.from({ length: 60 }, (_, i) => i)
  });
  assert.equal(clean.password, '[redacted]');
  assert.equal(clean.apiKey, '[redacted]');
  assert.equal(clean.nested.authorization, '[redacted]');
  assert.equal(clean.nested.cookieHeader, '[redacted]');
  assert.equal(clean.nested.ok, 'yes');
  assert.match(clean.big, /\.\.\. \[3000 more chars\]$/);
  assert.equal(clean.bytes, '[16 bytes]');
  assert.equal(clean.list.length, 51);
  const circular = { a: 1 };
  circular.self = circular;
  assert.equal(sanitize(circular).self, '[circular]');
});

test('an error keeps its MySQL details, whether the connection died, and its stack', () => {
  const error = new Error("Data truncated for column 'cf_region_code' at row 1");
  error.code = 'WARN_DATA_TRUNCATED';
  error.errno = 1265;
  error.sqlMessage = "Data truncated for column 'cf_region_code' at row 1";
  error.fatal = false;
  const out = serializeError(error);
  assert.equal(out.code, 'WARN_DATA_TRUNCATED');
  assert.equal(out.errno, 1265);
  assert.match(out.sqlMessage, /cf_region_code/);
  assert.equal(out.fatal, false);
  assert.ok(Array.isArray(out.stack) && out.stack.length > 0);
});

function serve(app, run) {
  const server = http.createServer(app);
  return new Promise((resolve, reject) => server.listen(0, '127.0.0.1', async () => {
    try { await run(`http://127.0.0.1:${server.address().port}`); resolve(); } catch (error) { reject(error); } finally { server.close(); }
  }));
}

test('a server error answers a public code and the request id, never Node or MySQL codes', async () => {
  assert.equal(publicCode({ code: 'ERR_INVALID_ARG_TYPE' }), 'internal_server_error');
  assert.equal(publicCode({ code: 'ER_NET_PACKET_TOO_LARGE' }), 'internal_server_error');
  assert.equal(publicCode({ code: 'provider_unavailable' }), 'provider_unavailable');

  const app = express();
  app.use((req, _res, next) => { req.requestId = 'req-42'; next(); });
  app.get('/boom', () => {
    const error = new TypeError('The "data" argument must be of type string. Received undefined');
    error.code = 'ERR_INVALID_ARG_TYPE';
    throw error;
  });
  app.get('/refused', (_req, _res, next) => next(Object.assign(new Error('slow down'), { status: 429, code: 'rate_limited' })));
  app.use(errorHandler);
  await serve(app, async base => {
    const boom = await fetch(`${base}/boom`);
    assert.equal(boom.status, 500);
    assert.deepEqual(await boom.json(), { error: 'internal_server_error', requestId: 'req-42' });
    const refused = await fetch(`${base}/refused`);
    assert.equal(refused.status, 429);
    assert.deepEqual(await refused.json(), { error: 'rate_limited', requestId: 'req-42' });
  });
});

test('the server logs only through the logger: no plain console output is left in the backend source', () => {
  // console.debug stays allowed: it is used only inside page.evaluate callbacks, which run in the
  // headless Chrome of the dictionary agent, where the Node logger does not exist.
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(__dirname, '..', '..');
  const files = [path.join(root, 'server.js')];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) files.push(full);
    }
  };
  walk(path.join(root, 'src'));
  const found = [];
  for (const file of files) {
    fs.readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
      if (/\bconsole\.(log|info|warn|error)\(/.test(line)) found.push(`${path.relative(root, file)}:${index + 1}`);
    });
  }
  assert.deepEqual(found, []);
});

// A pool and connection that record what the transaction does with them.
function fakePool(script) {
  const events = [];
  let attempt = 0;
  const connection = {
    beginTransaction: async () => { events.push('begin'); },
    commit: async () => { events.push('commit'); },
    rollback: async () => {
      events.push('rollback');
      if (script.rollbackFails) throw Object.assign(new Error("Can't add new command when connection is in closed state"), { code: 'CLOSED' });
    },
    release: () => events.push('release'),
    destroy: () => events.push('destroy')
  };
  const pool = { getConnection: async () => connection };
  const work = async () => {
    attempt += 1;
    const failure = script.failures[attempt - 1];
    if (failure) throw failure;
    return 'done';
  };
  return { pool, work, events, attempts: () => attempt };
}

test('a deadlock is retried after a short random pause; the connection goes back to the pool', async () => {
  const deadlock = Object.assign(new Error('Deadlock found'), { code: 'ER_LOCK_DEADLOCK' });
  const fake = fakePool({ failures: [deadlock] });
  const result = await new DatabaseClient(fake.pool).transaction(fake.work);
  assert.equal(result, 'done');
  assert.equal(fake.attempts(), 2);
  assert.deepEqual(fake.events, ['begin', 'rollback', 'begin', 'commit', 'release']);
  assert.ok(retryPauseMs(1, () => 0) === 20 && retryPauseMs(2, () => 1) === 120);
});

test('a connection that died is destroyed, not returned to the pool, and the original error is thrown', async () => {
  const packet = Object.assign(new Error('Got a packet bigger than max_allowed_packet'), { code: 'ER_NET_PACKET_TOO_LARGE', fatal: true });
  const fatal = fakePool({ failures: [packet] });
  await assert.rejects(new DatabaseClient(fatal.pool).transaction(fatal.work), error => error === packet);
  assert.deepEqual(fatal.events, ['begin', 'destroy']);

  const failed = Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY' });
  const rollbackDies = fakePool({ failures: [failed], rollbackFails: true });
  await assert.rejects(new DatabaseClient(rollbackDies.pool).transaction(rollbackDies.work), error => error === failed);
  assert.deepEqual(rollbackDies.events, ['begin', 'rollback', 'destroy']);
});
