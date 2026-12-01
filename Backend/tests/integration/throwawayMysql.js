'use strict';

// Shared by the integration tests: a THROWAWAY MySQL server (never one with real data), named in
//
//   ATLASAI_MIGRATION_TEST_MYSQL='{"host":"127.0.0.1","port":33099,"user":"root","password":"..."}'
//
// The tests drop and rebuild `atlasai` on that server, so `reset` guards itself three ways before
// touching anything: the server must be on this machine (127.0.0.1 or localhost), the marker
// database `atlasai_migration_test_marker` must exist (created only on a server that has no
// `atlasai` at all), and `atlasai`, if present, must hold no conversation and no visitor other
// than the tests' own. Without the environment variable the tests are skipped.

const assert = require('node:assert/strict');
const mysql = require('mysql2/promise');
const { splitStatements } = require('../../src/database/migrations');

const settings = process.env.ATLASAI_MIGRATION_TEST_MYSQL ? JSON.parse(process.env.ATLASAI_MIGRATION_TEST_MYSQL) : null;
const skip = settings ? false : 'ATLASAI_MIGRATION_TEST_MYSQL is not set';
const MARKER = 'atlasai_migration_test_marker';
// Visitors the tests create carry this first_seen time, so the guard can tell them from real ones.
const TEST_VISITOR_FIRST_SEEN = 1;

async function connect(extra = {}) {
  return mysql.createConnection({
    ...settings,
    charset: 'utf8mb4',
    timezone: 'Z',
    supportBigNumbers: true,
    bigNumberStrings: true,
    ...extra
  });
}

async function schemaExists(connection, name) {
  const [rows] = await connection.query('SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [name]);
  return rows.length > 0;
}

async function tableExists(connection, table) {
  const [rows] = await connection.query(
    'SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?', ['atlasai', table]
  );
  return rows.length > 0;
}

async function guard(connection) {
  assert.ok(['127.0.0.1', 'localhost', '::1'].includes(String(settings.host)), 'the test server must be on this machine');
  const hasAtlasai = await schemaExists(connection, 'atlasai');
  if (!(await schemaExists(connection, MARKER))) {
    assert.equal(hasAtlasai, false, 'refusing: this server has an atlasai database and no test marker');
    await connection.query(`CREATE DATABASE \`${MARKER}\``);
  }
  if (hasAtlasai) {
    if (await tableExists(connection, 'visitors')) {
      const [[count]] = await connection.query('SELECT COUNT(*) AS n FROM `atlasai`.`visitors` WHERE first_seen_unix_ms <> ?', [TEST_VISITOR_FIRST_SEEN]);
      assert.equal(Number(count.n), 0, 'refusing: atlasai.visitors holds visitors the tests did not make');
    }
    if (await tableExists(connection, 'conversations')) {
      const [[count]] = await connection.query('SELECT COUNT(*) AS n FROM `atlasai`.`conversations`');
      assert.equal(Number(count.n), 0, 'refusing: atlasai.conversations holds rows');
    }
  }
}

async function reset(connection) {
  await guard(connection);
  await connection.query('DROP DATABASE IF EXISTS `atlasai`');
  await connection.query('CREATE DATABASE `atlasai` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci');
}

async function run(connection, sql) {
  for (const statement of splitStatements(sql)) await connection.query(statement.sql);
}

module.exports = { TEST_VISITOR_FIRST_SEEN, connect, guard, reset, run, settings, skip };
