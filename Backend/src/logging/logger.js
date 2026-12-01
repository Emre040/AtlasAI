'use strict';

// Structured logs: one JSON object per line, so an operator can filter and count them (podman
// logs, journald, PM2) and every line of one request carries the same requestId. They are stored
// as JSON and made readable when read, for example `podman logs atlasai | jq`.
//
//   log.error('HTTP_ERROR', 'Request failed', { requestId, status: 500, error });
//   -> {"time":"2026-12-01T13:05:44.134Z","level":"error","event":"HTTP_ERROR","msg":"Request failed",
//       "requestId":"...","status":500,"error":{"name":"TypeError","message":"...","stack":[...]}}
//
// Levels: debug < info < warn < error < fatal; LOG_LEVEL sets the lowest written (default info).
// warn and above go to stderr, the rest to stdout, unless LOG_STREAM=stderr sends every line to
// stderr: a script whose standard output is its data (scripts/export-evaluation.js) sets it.
//
// Never log secrets or personal data: values under keys that name a credential are replaced by
// "[redacted]", long strings are cut, and callers pass ids and sizes rather than question text.

const LEVELS = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40, fatal: 50 });
const SECRET_KEY = /(pass(word|wd)?|secret|token|authorization|cookie|api[-_]?key|private[-_]?key|credential|session[-_]?id|csrf)/i;
const MAX_STRING_CHARS = 2000;
const MAX_STACK_LINES = 25;
const MAX_ARRAY_ITEMS = 50;
const MAX_OBJECT_KEYS = 100;
const MAX_DEPTH = 6;

function levelValue(name) {
  return LEVELS[String(name || '').toLowerCase()] ?? LEVELS.info;
}

function truncate(text) {
  return text.length > MAX_STRING_CHARS
    ? `${text.slice(0, MAX_STRING_CHARS)}... [${text.length - MAX_STRING_CHARS} more chars]`
    : text;
}

// An error as plain fields: what happened (name, message, code), the MySQL details when there
// are any (errno, sqlState, sqlMessage names the column for WARN_DATA_TRUNCATED), whether the
// connection died with it (fatal), and where (the first lines of the stack).
function serializeError(error, depth = 0) {
  if (!(error instanceof Error)) return sanitize(error, depth + 1);
  const out = { name: error.name, message: truncate(String(error.message || '')) };
  for (const key of ['code', 'errno', 'sqlState', 'sqlMessage', 'status', 'statusCode', 'fatal']) {
    if (error[key] !== undefined && error[key] !== null) out[key] = sanitize(error[key], depth + 1);
  }
  if (typeof error.stack === 'string') {
    out.stack = error.stack.split('\n').slice(1, 1 + MAX_STACK_LINES).map(line => line.trim());
  }
  if (error.cause !== undefined && depth < 2) out.cause = serializeError(error.cause, depth + 1);
  return out;
}

function sanitize(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return truncate(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return `[${typeof value}]`;
  if (value instanceof Error) return serializeError(value, depth);
  if (Buffer.isBuffer(value)) return `[${value.length} bytes]`;
  if (value instanceof Date) return value.toISOString();
  if (depth >= MAX_DEPTH) return '[too deep]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ARRAY_ITEMS).map(item => sanitize(item, depth + 1, seen));
    if (value.length > MAX_ARRAY_ITEMS) items.push(`[${value.length - MAX_ARRAY_ITEMS} more items]`);
    return items;
  }
  const out = {};
  const keys = Object.keys(value);
  for (const key of keys.slice(0, MAX_OBJECT_KEYS)) {
    out[key] = SECRET_KEY.test(key) ? '[redacted]' : sanitize(value[key], depth + 1, seen);
  }
  if (keys.length > MAX_OBJECT_KEYS) out['...'] = `${keys.length - MAX_OBJECT_KEYS} more keys`;
  return out;
}

function createLogger({
  level = process.env.LOG_LEVEL,
  bindings = {},
  write = null,
  now = () => new Date()
} = {}) {
  const threshold = levelValue(level || 'info');

  function emit(levelName, event, msg, fields) {
    if (LEVELS[levelName] < threshold) return;
    const record = {
      time: now().toISOString(),
      level: levelName,
      event: String(event || 'LOG'),
      msg: msg ? truncate(String(msg)) : undefined,
      ...sanitize(bindings),
      ...sanitize(fields || {})
    };
    if (record.msg === undefined) delete record.msg;
    let line;
    try {
      line = JSON.stringify(record);
    } catch (error) {
      line = JSON.stringify({ time: record.time, level: levelName, event: record.event, msg: 'log line could not be serialized', reason: error.message });
    }
    if (write) {
      write(levelName, line);
    } else if (LEVELS[levelName] >= LEVELS.warn || process.env.LOG_STREAM === 'stderr') {
      process.stderr.write(`${line}\n`);
    } else {
      process.stdout.write(`${line}\n`);
    }
  }

  const logger = {
    debug: (event, msg, fields) => emit('debug', event, msg, fields),
    info: (event, msg, fields) => emit('info', event, msg, fields),
    warn: (event, msg, fields) => emit('warn', event, msg, fields),
    error: (event, msg, fields) => emit('error', event, msg, fields),
    fatal: (event, msg, fields) => emit('fatal', event, msg, fields),
    // A logger whose lines all carry these fields, such as { requestId }.
    child: extra => createLogger({ level: level || 'info', bindings: { ...bindings, ...extra }, write, now }),
    enabled: levelName => LEVELS[levelName] >= threshold
  };
  return logger;
}

// Console-style arguments as one message, for the verbose diagnostics switches.
function joinArgs(args) {
  return args.map(arg => {
    if (typeof arg === 'string') return arg;
    if (arg instanceof Error) return arg.message;
    try { return JSON.stringify(arg); } catch { return String(arg); }
  }).join(' ');
}

const log = createLogger();

module.exports = { LEVELS, createLogger, joinArgs, log, sanitize, serializeError };
