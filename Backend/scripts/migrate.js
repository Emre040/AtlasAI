'use strict';

// Brings the database the server is configured for (Backend/.env, HPA_DB_*) up to the schema
// this code expects. See src/database/migrations.js for the rules.
//
//   node scripts/migrate.js status   read only: target, applied, pending, problems (default)
//   node scripts/migrate.js apply    applies what is pending, under a lock
//
// Exit codes: 0 up to date (or applied), 3 pending (status), 2 refused (problems), 1 error.

const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
const mysql = require('mysql2/promise');
const { requireDatabaseConfig } = require('../src/database/client');
const { applyMigrations, loadMigrations, migrationStatus } = require('../src/database/migrations');

function printPlan({ state, plan, migrations }) {
  const applied = new Map((state.ledger || []).map(row => [Number(row.version), row]));
  for (const migration of migrations) {
    const row = applied.get(migration.version);
    const mark = row ? (row.mode === 'baseline' ? 'baseline (recorded)' : 'applied') : 'pending';
    const when = row ? ` ${new Date(Number(row.applied_unix_ms)).toISOString()}` : '';
    console.log(`  ${migration.file.padEnd(36)} ${mark}${when}`);
  }
  if (!state.ledger) console.log('  (no ledger table yet)');
  for (const note of plan.notes) console.log(`  note: ${note}`);
  for (const problem of plan.problems) console.log(`  PROBLEM: ${problem}`);
  const pending = plan.steps.filter(step => step.action === 'apply' || step.action === 'baseline');
  if (pending.length && !plan.problems.length) {
    console.log(`  apply would: ${plan.steps.map(step => step.action === 'create-ledger' ? 'create the ledger' : `${step.action} ${step.migration.file}`).join(', ')}`);
  }
}

async function main() {
  const command = process.argv[2] || 'status';
  if (!['status', 'apply'].includes(command)) {
    console.error('Usage: node scripts/migrate.js status|apply');
    return 1;
  }
  const config = requireDatabaseConfig();
  const migrations = loadMigrations();
  console.log(`Target: MySQL ${config.user}@${config.host}, connection database ${config.database}; migrations act on \`atlasai\`.`);
  const connection = await mysql.createConnection({
    host: config.host,
    user: config.user,
    password: config.password,
    database: config.database,
    charset: 'utf8mb4',
    timezone: 'Z',
    supportBigNumbers: true,
    bigNumberStrings: true
  });
  try {
    if (command === 'status') {
      const status = await migrationStatus(connection, migrations);
      printPlan(status);
      if (status.plan.problems.length) return 2;
      return status.plan.steps.length ? 3 : 0;
    }
    const before = await migrationStatus(connection, migrations);
    printPlan(before);
    if (before.plan.problems.length) return 2;
    if (!before.plan.steps.length) {
      console.log('Up to date; nothing to apply.');
      return 0;
    }
    const result = await applyMigrations(connection, {
      migrations,
      onStep: step => {
        if (step.action === 'create-ledger') console.log('  created the ledger atlasai.schema_migrations');
        else console.log(`  ${step.action === 'baseline' ? 'recorded' : 'applied'} ${step.migration.file} (${step.executionMs} ms)`);
      }
    });
    console.log(`Done: ${result.done.length} migration(s).`);
    return 0;
  } finally {
    await connection.end();
  }
}

main().then(code => {
  process.exitCode = code;
}).catch(error => {
  console.error(`Migration failed: ${error.message}`);
  if (error.problems) for (const problem of error.problems) console.error(`  - ${problem}`);
  process.exitCode = error.code === 'MIGRATION_REFUSED' ? 2 : 1;
});
