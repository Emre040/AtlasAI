'use strict';

// The request log (request_events): values checked against the schema's columns, the request id,
// and what is logged when a write fails.

const test = require('node:test');
const assert = require('node:assert/strict');

const { checkRow, checkValue, parseTableColumns } = require('../../src/database/columnRules');
const { COLUMN_RULES, RequestEventRepository } = require('../../src/database/repositories/requestEvents');
const { createRequestEventMiddleware } = require('../../src/http/middleware/requestEvents');

test('column rules come from schema.sql: enums, lengths, ASCII-only columns, nullability', () => {
  assert.deepEqual(COLUMN_RULES.get('request_method').values, ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'CONNECT', 'TRACE']);
  assert.equal(COLUMN_RULES.get('request_method').nullable, false);
  assert.equal(COLUMN_RULES.get('cf_country_code').length, 2);
  assert.equal(COLUMN_RULES.get('cf_timezone').ascii, true);
  assert.equal(COLUMN_RULES.get('request_port').type, 'SMALLINT');
  assert.equal(COLUMN_RULES.get('request_port').unsigned, true);
  const custom = parseTableColumns("CREATE TABLE `atlasai`.`t` (\n  `a` DECIMAL(4,2) NULL,\n  `b` ENUM('x','y') NOT NULL\n) ENGINE=InnoDB", 't');
  assert.equal(custom.get('a').precision, 4);
  assert.deepEqual(custom.get('b').values, ['x', 'y']);
});

test('a value a column cannot hold is fixed or left out, and the reason is named, not the value', () => {
  const rules = COLUMN_RULES;
  assert.deepEqual(checkValue(rules.get('request_method'), 'get'), { value: 'GET', reason: 'case_normalized' });
  assert.deepEqual(checkValue(rules.get('request_method'), 'PROPFIND'), { blocked: 'not_an_allowed_value' });
  assert.deepEqual(checkValue(rules.get('cf_visitor_scheme'), 'gopher'), { value: null, reason: 'not_an_allowed_value' });
  assert.deepEqual(checkValue(rules.get('cf_timezone'), 'Europe/Zürich'), { value: 'Europe/Z?rich', reason: 'non_ascii_replaced' });
  assert.deepEqual(checkValue(rules.get('cf_country_code'), 'SWE'), { value: null, reason: 'too_long' });
  assert.equal(checkValue(rules.get('x_forwarded_host'), 'h'.repeat(300)).value.length, 255);
  assert.deepEqual(checkValue(rules.get('request_port'), 70000), { value: null, reason: 'out_of_range' });
  assert.deepEqual(checkValue(rules.get('request_port'), 'abc'), { value: null, reason: 'not_an_integer' });
  assert.deepEqual(checkValue(rules.get('request_port'), 8443), { value: 8443 });

  const row = checkRow(rules, { request_method: 'GET', cf_country_code: 'SE', cf_timezone: 'Asia/東京', not_a_column: 'kept' });
  assert.deepEqual(row.adjustments, [{ column: 'cf_timezone', reason: 'non_ascii_replaced' }]);
  assert.equal(row.values.not_a_column, 'kept');
  assert.deepEqual(row.blocked, []);
});

function fakeDb() {
  const statements = [];
  const tx = { execute: async (sql, params) => { statements.push({ sql, params }); return [{ insertId: 11, affectedRows: 1 }]; } };
  return { statements, db: { transaction: async work => work(tx), execute: tx.execute } };
}

test('begin writes the fixed values with the id it is given and reports what it fixed', async () => {
  const { db, statements } = fakeDb();
  const repository = new RequestEventRepository(db);
  const id = { bytes: Buffer.alloc(16, 1), text: '01a2-test' };
  const started = await repository.begin({ values: { request_method: 'GET', cf_timezone: 'Europe/Zürich' }, botDetectionIds: [] }, 1000, id);
  assert.equal(started.publicId, '01a2-test');
  assert.deepEqual(started.adjustments, [{ column: 'cf_timezone', reason: 'non_ascii_replaced' }]);
  assert.ok(statements[0].params.includes('Europe/Z?rich'));
  assert.ok(statements[0].params[0].equals(id.bytes));

  await assert.rejects(
    repository.begin({ values: { request_method: 'PROPFIND' }, botDetectionIds: [] }, 1000, id),
    error => error.code === 'REQUEST_EVENT_SKIPPED' && error.blocked[0].column === 'request_method'
  );
});

function fakeResponse() {
  const listeners = {};
  return {
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    once(event, fn) { listeners[event] = fn; },
    emit(event) { listeners[event]?.(); }
  };
}

test('every request gets an id in its response header; a failed write is logged with the MySQL message', async () => {
  const failure = Object.assign(new Error("Data truncated for column 'cf_region_code' at row 1"), {
    code: 'WARN_DATA_TRUNCATED', sqlMessage: "Data truncated for column 'cf_region_code' at row 1"
  });
  const repository = { begin: async () => { throw failure; }, finish: async () => ({}) };
  const middleware = createRequestEventMiddleware(repository, { trustedProxyHops: 0 });
  const req = { method: 'GET', path: '/conversations', headers: {}, socket: { remoteAddress: '127.0.0.1' }, get: () => undefined };
  const res = fakeResponse();
  const logged = [];
  const originalError = process.stderr.write;
  process.stderr.write = (line) => { logged.push(String(line)); return true; };
  try {
    await new Promise((resolve, reject) => middleware(req, res, (error) => (error ? reject(error) : resolve())));
  } finally {
    process.stderr.write = originalError;
  }
  assert.match(res.headers['x-request-id'], /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-/);
  assert.equal(req.requestId, res.headers['x-request-id']);
  const record = JSON.parse(logged.find(line => line.includes('REQUEST_EVENT_WRITE_FAILED')));
  assert.equal(record.requestId, req.requestId);
  assert.equal(record.step, 'begin');
  assert.equal(record.error.code, 'WARN_DATA_TRUNCATED');
  assert.match(record.error.sqlMessage, /cf_region_code/);
});

test('finish takes the visitor row before the request row, so a visitor\'s simultaneous requests cannot deadlock', async () => {
  const { db, statements } = fakeDb();
  await new RequestEventRepository(db).finish(11, { values: { response_status: 200, received_unix_ms: 1000 } }, { visitorId: 7 });
  assert.match(statements[0].sql, /UPDATE `atlasai`\.`visitors`/);
  assert.match(statements[1].sql, /UPDATE `atlasai`\.`request_events`/);

  const anonymous = fakeDb();
  await new RequestEventRepository(anonymous.db).finish(12, { values: { response_status: 401, received_unix_ms: 1000 } }, null);
  assert.equal(anonymous.statements.length, 1);
  assert.match(anonymous.statements[0].sql, /UPDATE `atlasai`\.`request_events`/);
});
