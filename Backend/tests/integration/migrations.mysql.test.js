'use strict';

// Migrations against a real, THROWAWAY MySQL server (never a server with real data):
//
//   ATLASAI_MIGRATION_TEST_MYSQL='{"host":"127.0.0.1","port":33099,"user":"root","password":"..."}' \
//     node --test tests/integration/migrations.mysql.test.js
//
// The test drops and rebuilds `atlasai` on that server between cases, so it guards itself three
// ways before touching anything: the server must be on this machine (127.0.0.1 or localhost), the
// marker database `atlasai_migration_test_marker` must exist (the test creates it only on a server
// that has no `atlasai` at all), and `atlasai`, if present, must hold no visitor and no
// conversation. Without the environment variable the tests are skipped.

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const mysql = require('mysql2/promise');
const {
  applyMigrations,
  loadMigrations,
  migrationStatus,
  splitStatements
} = require('../../src/database/migrations');

const settings = process.env.ATLASAI_MIGRATION_TEST_MYSQL ? JSON.parse(process.env.ATLASAI_MIGRATION_TEST_MYSQL) : null;
const skip = settings ? false : 'ATLASAI_MIGRATION_TEST_MYSQL is not set';
const MARKER = 'atlasai_migration_test_marker';
const schemaSql = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'database', 'schema.sql'), 'utf8');

async function connect() {
  return mysql.createConnection({
    ...settings,
    charset: 'utf8mb4',
    timezone: 'Z',
    supportBigNumbers: true,
    bigNumberStrings: true
  });
}

async function schemaExists(connection, name) {
  const [rows] = await connection.query('SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [name]);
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
    for (const table of ['visitors', 'conversations']) {
      const [found] = await connection.query(
        'SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?', ['atlasai', table]
      );
      if (!found.length) continue;
      const [[count]] = await connection.query(`SELECT COUNT(*) AS n FROM \`atlasai\`.\`${table}\``);
      assert.equal(Number(count.n), 0, `refusing: atlasai.${table} holds rows`);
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

// The structure of `atlasai` without the ledger: tables, columns, indexes, foreign keys, checks.
async function snapshot(connection) {
  const q = async (sql) => (await connection.query(sql, ['atlasai']))[0].map(row => JSON.stringify(row)).sort();
  return {
    tables: await q(`SELECT TABLE_NAME, ENGINE, TABLE_COLLATION, TABLE_COMMENT FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME <> 'schema_migrations'`),
    columns: await q(`SELECT TABLE_NAME, COLUMN_NAME, ORDINAL_POSITION, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA,
        CHARACTER_SET_NAME, COLLATION_NAME, COLUMN_COMMENT, GENERATION_EXPRESSION FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME <> 'schema_migrations'`),
    indexes: await q(`SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME <> 'schema_migrations'`),
    foreignKeys: await q(`SELECT k.TABLE_NAME, k.CONSTRAINT_NAME, k.COLUMN_NAME, k.ORDINAL_POSITION, k.REFERENCED_TABLE_NAME,
        k.REFERENCED_COLUMN_NAME, r.UPDATE_RULE, r.DELETE_RULE
      FROM information_schema.KEY_COLUMN_USAGE k
      JOIN information_schema.REFERENTIAL_CONSTRAINTS r
        ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
      WHERE k.TABLE_SCHEMA = ?`),
    checks: await q(`SELECT c.CONSTRAINT_NAME, c.CHECK_CLAUSE FROM information_schema.CHECK_CONSTRAINTS c
      WHERE c.CONSTRAINT_SCHEMA = ?`)
  };
}

async function ledger(connection) {
  const [rows] = await connection.query('SELECT version, mode FROM `atlasai`.`schema_migrations` ORDER BY version');
  return rows.map(row => `${row.version}:${row.mode}`);
}

test('a new database built by the migrations has exactly the structure of schema.sql', { skip }, async () => {
  const connection = await connect();
  try {
    await reset(connection);
    await run(connection, schemaSql);
    const expected = await snapshot(connection);

    await reset(connection);
    const result = await applyMigrations(connection);
    assert.deepEqual(result.done.map(step => `${step.version}:${step.mode}`), ['1:applied', '2:applied']);
    assert.deepEqual(await snapshot(connection), expected);
    assert.deepEqual(await ledger(connection), ['1:applied', '2:applied']);
  } finally {
    await connection.end();
  }
});

test('a database made before migrations gets the baseline recorded, not run, and keeps its rows', { skip }, async () => {
  const connection = await connect();
  try {
    await reset(connection);
    await run(connection, schemaSql);
    const expected = await snapshot(connection);

    await reset(connection);
    await run(connection, loadMigrations()[0].sql);
    // The baseline's own catalog rows stand in for the data of a running install.
    const [[modelsBefore]] = await connection.query('SELECT COUNT(*) AS n FROM `atlasai`.`inference_models`');
    assert.ok(Number(modelsBefore.n) > 0);

    const result = await applyMigrations(connection);
    assert.deepEqual(result.done.map(step => `${step.version}:${step.mode}`), ['1:baseline', '2:applied']);
    assert.deepEqual(await snapshot(connection), expected);
    const [[modelsAfter]] = await connection.query('SELECT COUNT(*) AS n FROM `atlasai`.`inference_models`');
    assert.equal(modelsAfter.n, modelsBefore.n);
  } finally {
    await connection.end();
  }
});

test('running apply again changes nothing', { skip }, async () => {
  const connection = await connect();
  try {
    await reset(connection);
    await applyMigrations(connection);
    const before = await snapshot(connection);
    const again = await applyMigrations(connection);
    assert.deepEqual(again.done, []);
    assert.deepEqual(await snapshot(connection), before);
  } finally {
    await connection.end();
  }
});

test('a database with only part of the baseline is refused and left as it is', { skip }, async () => {
  const connection = await connect();
  try {
    await reset(connection);
    const statements = splitStatements(loadMigrations()[0].sql);
    const visitors = statements.find(statement => /CREATE TABLE `atlasai`\.`visitors`/.test(statement.sql));
    await connection.query('SET NAMES utf8mb4');
    await connection.query(visitors.sql);
    const before = await snapshot(connection);
    await assert.rejects(applyMigrations(connection), error => error.code === 'MIGRATION_REFUSED' && /not the whole baseline/.test(error.message));
    assert.deepEqual(await snapshot(connection), before);
    const [ledgerTables] = await connection.query("SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'atlasai' AND TABLE_NAME = 'schema_migrations'");
    assert.equal(ledgerTables.length, 0);
  } finally {
    await connection.end();
  }
});

test('a migration edited after it ran is refused', { skip }, async () => {
  const connection = await connect();
  try {
    await reset(connection);
    await applyMigrations(connection);
    const edited = loadMigrations().map(migration => (
      migration.version === 2 ? { ...migration, checksum: '0'.repeat(64) } : migration
    ));
    const status = await migrationStatus(connection, edited);
    assert.equal(status.plan.problems.length, 1);
    assert.match(status.plan.problems[0], /was changed after it ran/);
    await assert.rejects(applyMigrations(connection, { migrations: edited }), error => error.code === 'MIGRATION_REFUSED');
  } finally {
    await connection.end();
  }
});
