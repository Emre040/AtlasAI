'use strict';

// The request log against a real, throwaway MySQL (see throwawayMysql.js): many requests of one
// visitor finishing at the same moment, as when a browser sends several requests at once.

const test = require('node:test');
const assert = require('node:assert/strict');
const mysql = require('mysql2/promise');
const { applyMigrations } = require('../../src/database/migrations');
const { DatabaseClient } = require('../../src/database/client');
const { RequestEventRepository } = require('../../src/database/repositories/requestEvents');
const { createUuidV7 } = require('../../src/shared/ids');
const { TEST_VISITOR_FIRST_SEEN, connect, reset, settings, skip } = require('./throwawayMysql');

const REQUESTS = 60;

test('requests of one visitor that finish at the same moment do not deadlock', { skip }, async () => {
  const admin = await connect();
  const pool = mysql.createPool({ ...settings, connectionLimit: 20, charset: 'utf8mb4', timezone: 'Z', supportBigNumbers: true, bigNumberStrings: true });
  try {
    await reset(admin);
    await applyMigrations(admin);
    const [visitor] = await admin.query(
      'INSERT INTO `atlasai`.`visitors` (public_id, first_seen_unix_ms, last_seen_unix_ms) VALUES (?, ?, ?)',
      [createUuidV7().bytes, TEST_VISITOR_FIRST_SEEN, TEST_VISITOR_FIRST_SEEN]
    );
    const repository = new RequestEventRepository(new DatabaseClient(pool));
    const values = { ingress: 'direct', request_method: 'GET', request_scheme: 'http', request_host: '127.0.0.1', request_path: '/conversations' };
    const now = Date.now();
    const ids = [];
    for (let i = 0; i < REQUESTS; i += 1) ids.push((await repository.begin({ values, botDetectionIds: [] }, now)).id);

    // The client logs every retried deadlock (DB_TRANSACTION_RETRY); none may happen.
    const retries = [];
    const write = process.stderr.write;
    process.stderr.write = (chunk, ...rest) => {
      if (String(chunk).includes('DB_TRANSACTION_RETRY')) retries.push(String(chunk));
      return write.call(process.stderr, chunk, ...rest);
    };
    try {
      await Promise.all(ids.map(id => repository.finish(
        id,
        { values: { response_status: 200, duration_us: 1500, received_unix_ms: now } },
        { visitorId: visitor.insertId }
      )));
    } finally {
      process.stderr.write = write;
    }
    assert.equal(retries.length, 0, `deadlocks were retried: ${retries.length}`);

    const [[counted]] = await admin.query('SELECT request_count FROM `atlasai`.`visitors` WHERE id = ?', [visitor.insertId]);
    assert.equal(Number(counted.request_count), REQUESTS);
    const [[finished]] = await admin.query(
      'SELECT COUNT(*) AS n FROM `atlasai`.`request_events` WHERE visitor_id = ? AND response_status = 200', [visitor.insertId]
    );
    assert.equal(Number(finished.n), REQUESTS);
  } finally {
    await pool.end();
    await admin.end();
  }
});
