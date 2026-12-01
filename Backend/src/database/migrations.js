'use strict';

// Database migrations: how every AtlasAI database (a new one, Aurem's, HPA's) gets from the schema
// it has to the one the code expects, the same way everywhere.
//
// - Backend/migrations/NNNN_name.sql, applied in number order. 0001_baseline.sql is the whole
//   schema as it was when migrations began; every later file adds to it. src/database/schema.sql
//   stays the readable picture of the result, and a test checks the two agree.
// - The ledger `atlasai`.`schema_migrations` records each migration once with the SHA-256 of its
//   file, so an edited migration is noticed and refused, never run twice.
// - A database that already has the baseline (every database made before migrations began) only
//   gets the baseline RECORDED, after its tables and columns are checked against 0001; nothing in
//   it is run. A database with only part of the baseline is refused and left alone.
// - Migrations only ever add. A file with DROP, TRUNCATE, DELETE, UPDATE, RENAME, REPLACE or a
//   column change (MODIFY, CHANGE) is refused before anything runs, so no migration can remove or
//   rewrite data. Changes of that kind are done by a person, deliberately, outside this runner.
//   The one exception is UPDATE in the baseline: it sets the prices of the model catalog rows the
//   baseline itself inserts, and the baseline only ever runs on a database with no AtlasAI tables.
// - One runner at a time: a MySQL named lock is held while applying.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MIGRATIONS_DIR = path.join(__dirname, '..', '..', 'migrations');
const SCHEMA = 'atlasai';
const LEDGER_TABLE = 'schema_migrations';
const LEDGER = `\`${SCHEMA}\`.\`${LEDGER_TABLE}\``;
const LOCK_NAME = 'atlasai.schema_migrations';
const LOCK_WAIT_SECONDS = 30;
const FILE_PATTERN = /^(\d{4})_([a-z0-9_]+)\.sql$/;

const LEDGER_DDL = `CREATE TABLE IF NOT EXISTS ${LEDGER} (
  \`version\` INT UNSIGNED NOT NULL,
  \`name\` VARCHAR(255) NOT NULL,
  \`checksum_sha256\` CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`mode\` ENUM('applied','baseline') NOT NULL COMMENT 'baseline: recorded on a database that already had it, never run',
  \`applied_unix_ms\` BIGINT UNSIGNED NOT NULL,
  \`execution_ms\` INT UNSIGNED NOT NULL,
  \`applied_by\` VARCHAR(255) NOT NULL COMMENT 'MySQL user and host that ran it',
  PRIMARY KEY (\`version\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`;

// What may never appear in a migration (outside comments and quoted text). `baseline: true`
// marks the rules the baseline is held to as well.
const FORBIDDEN = Object.freeze([
  [/\bDROP\b/i, 'DROP removes tables, columns, indexes or data', true],
  [/\bTRUNCATE\b/i, 'TRUNCATE removes data', true],
  [/\bDELETE\s+FROM\b/i, 'DELETE removes data', true],
  [/(?<!\bON\s+)\bUPDATE\s+(?!RESTRICT\b|CASCADE\b|SET\s+NULL\b|NO\s+ACTION\b|CURRENT_TIMESTAMP\b)/i, 'UPDATE rewrites data', false],
  [/\bRENAME\b/i, 'RENAME changes names other code depends on', true],
  [/\bREPLACE\b/i, 'REPLACE overwrites rows or objects', true],
  [/\bALTER\s+TABLE\b[^;]*?\b(MODIFY|CHANGE)\b/i, 'MODIFY or CHANGE alters a column and can lose data', true]
]);

function checksum(text) {
  return crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

// SQL text split into statements on semicolons that are not inside quotes, backticks or
// comments; `masked` is the same statement with comments and quoted text blanked out, for the
// checks above.
function splitStatements(sql) {
  const statements = [];
  let current = '';
  let masked = '';
  let state = 'code';
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (state === 'code') {
      if (ch === "'" || ch === '"' || ch === '`') {
        state = ch;
        current += ch;
        masked += ch === '`' ? ch : ' ';
      } else if (ch === '-' && next === '-' && /\s/.test(sql[i + 2] || '\n')) {
        state = 'line';
      } else if (ch === '#') {
        state = 'line';
      } else if (ch === '/' && next === '*') {
        state = 'block';
        i += 1;
      } else if (ch === ';') {
        if (current.trim()) statements.push({ sql: current.trim(), masked: masked.trim() });
        current = '';
        masked = '';
      } else {
        current += ch;
        masked += ch;
      }
    } else if (state === 'line') {
      if (ch === '\n') {
        state = 'code';
        current += '\n';
        masked += '\n';
      }
    } else if (state === 'block') {
      if (ch === '*' && next === '/') {
        state = 'code';
        i += 1;
        current += ' ';
        masked += ' ';
      }
    } else {
      // Inside a quoted string or a backtick name.
      current += ch;
      if (state === '`') masked += ch;
      else masked += ' ';
      if (ch === '\\' && state !== '`') {
        if (next !== undefined) {
          current += next;
          masked += ' ';
          i += 1;
        }
      } else if (ch === state) {
        if (next === state) {
          current += next;
          masked += state === '`' ? next : ' ';
          i += 1;
        } else {
          state = 'code';
        }
      }
    }
  }
  if (state !== 'code' && state !== 'line') throw new Error(`Unterminated ${state === 'block' ? 'comment' : `quote ${state}`} in SQL.`);
  if (current.trim()) statements.push({ sql: current.trim(), masked: masked.trim() });
  return statements;
}

// The reasons a migration file may not run; empty when it only adds.
function lintMigration(sql, { baseline = false } = {}) {
  const problems = [];
  splitStatements(sql).forEach((statement, index) => {
    for (const [pattern, reason, appliesToBaseline] of FORBIDDEN) {
      if (baseline && !appliesToBaseline) continue;
      if (pattern.test(statement.masked)) {
        problems.push(`statement ${index + 1} (${statement.sql.split('\n')[0].slice(0, 80)}): ${reason}`);
      }
    }
  });
  return problems;
}

// The tables 0001 creates, with their columns, from its CREATE TABLE statements.
function baselineTables(sql) {
  const tables = new Map();
  for (const statement of splitStatements(sql)) {
    const head = statement.sql.match(/^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?`atlasai`\.`([^`]+)`\s*\(/i);
    if (!head) continue;
    const columns = [...statement.sql.matchAll(/^\s*`([^`]+)`\s+[A-Z]/gm)].map(match => match[1]);
    tables.set(head[1], new Set(columns));
  }
  return tables;
}

// Every migration file in order, read and checked: numbered from 0001 without gaps, each
// one passing the checks above.
function loadMigrations(dir = MIGRATIONS_DIR) {
  const files = fs.readdirSync(dir).filter(name => name.endsWith('.sql')).sort();
  const migrations = [];
  for (const file of files) {
    const match = file.match(FILE_PATTERN);
    if (!match) throw new Error(`Migration file name ${file} is not NNNN_lowercase_name.sql.`);
    const version = Number.parseInt(match[1], 10);
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    migrations.push({ version, name: match[2], file, sql, checksum: checksum(sql) });
  }
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new Error(`Migrations must be numbered 0001, 0002, ... without gaps; found ${migration.file} at place ${index + 1}.`);
    }
    const problems = lintMigration(migration.sql, { baseline: migration.version === 1 });
    if (problems.length) {
      throw new Error(`Migration ${migration.file} may not run: ${problems.join('; ')}`);
    }
  });
  if (!migrations.length || migrations[0].name !== 'baseline') {
    throw new Error('The first migration must be 0001_baseline.sql.');
  }
  return migrations;
}

// What applying would do, from what the database holds. Pure, so the decisions can be tested
// without a database.
//   state.ledger: null when the ledger table does not exist, else [{ version, checksum_sha256, mode }]
//   state.tables: Map(table name -> Set(column names)) of `atlasai`, without the ledger
function planMigrations(migrations, state) {
  const steps = [];
  const problems = [];
  const notes = [];
  const byVersion = new Map(migrations.map(migration => [migration.version, migration]));

  if (state.ledger) {
    const applied = new Map(state.ledger.map(row => [Number(row.version), row]));
    for (const [version, row] of applied) {
      const migration = byVersion.get(version);
      if (!migration) {
        problems.push(`The database records migration ${version}, which this code does not have (newer code ran here?).`);
      } else if (row.checksum_sha256 !== migration.checksum) {
        problems.push(`Migration ${migration.file} was changed after it ran here; migrations are never edited, add a new one.`);
      }
    }
    for (const migration of migrations) {
      if (!applied.has(migration.version)) steps.push({ action: 'apply', migration });
    }
    const appliedMax = Math.max(0, ...applied.keys());
    for (const step of steps) {
      if (step.migration.version < appliedMax) {
        problems.push(`Migration ${step.migration.file} is missing here although a later one ran.`);
      }
    }
    return { steps, problems, notes, ledgerExists: true };
  }

  const expected = baselineTables(migrations[0].sql);
  const present = [...expected.keys()].filter(table => state.tables.has(table));
  if (state.tables.size === 0) {
    notes.push('The database has no AtlasAI tables yet: every migration runs, starting with the baseline.');
    steps.push({ action: 'create-ledger' });
    for (const migration of migrations) steps.push({ action: 'apply', migration });
    return { steps, problems, notes, ledgerExists: false };
  }
  if (present.length !== expected.size) {
    const missing = [...expected.keys()].filter(table => !state.tables.has(table));
    problems.push(`The database has some AtlasAI tables but not the whole baseline (missing: ${missing.join(', ')}); nothing is changed until a person looks.`);
    return { steps, problems, notes, ledgerExists: false };
  }
  for (const [table, columns] of expected) {
    const have = state.tables.get(table);
    const missingColumns = [...columns].filter(column => !have.has(column));
    if (missingColumns.length) {
      problems.push(`Table ${table} lacks baseline columns ${missingColumns.join(', ')}; the database is older or different than the baseline, nothing is changed.`);
    }
    const extra = [...have].filter(column => !columns.has(column));
    if (extra.length) notes.push(`Table ${table} has columns the baseline does not: ${extra.join(', ')} (kept as they are).`);
  }
  if (problems.length) return { steps, problems, notes, ledgerExists: false };
  notes.push('The database already has the baseline: it is recorded, not run.');
  steps.push({ action: 'create-ledger' });
  steps.push({ action: 'baseline', migration: migrations[0] });
  for (const migration of migrations.slice(1)) steps.push({ action: 'apply', migration });
  return { steps, problems, notes, ledgerExists: false };
}

// The database's state: its `atlasai` tables with their columns, and the ledger if it exists.
async function readState(connection) {
  const [rows] = await connection.query(
    `SELECT TABLE_NAME AS table_name, COLUMN_NAME AS column_name
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = ?
      ORDER BY TABLE_NAME, ORDINAL_POSITION`,
    [SCHEMA]
  );
  const tables = new Map();
  for (const row of rows) {
    if (row.table_name === LEDGER_TABLE) continue;
    if (!tables.has(row.table_name)) tables.set(row.table_name, new Set());
    tables.get(row.table_name).add(row.column_name);
  }
  const [ledgerTables] = await connection.query(
    'SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
    [SCHEMA, LEDGER_TABLE]
  );
  let ledger = null;
  if (ledgerTables.length) {
    [ledger] = await connection.query(`SELECT version, name, checksum_sha256, mode, applied_unix_ms FROM ${LEDGER} ORDER BY version`);
  }
  return { tables, ledger };
}

// Read only: what is applied, what is pending and what is wrong.
async function migrationStatus(connection, migrations = loadMigrations()) {
  const state = await readState(connection);
  const plan = planMigrations(migrations, state);
  return { state, plan, migrations };
}

async function runStatements(connection, migration) {
  const statements = splitStatements(migration.sql);
  for (let index = 0; index < statements.length; index += 1) {
    try {
      await connection.query(statements[index].sql);
    } catch (error) {
      const failure = new Error(
        `Migration ${migration.file} stopped at statement ${index + 1} of ${statements.length} ` +
        `(${statements[index].sql.split('\n')[0].slice(0, 100)}): ${error.code || ''} ${error.sqlMessage || error.message}`.trim(),
        { cause: error }
      );
      failure.code = 'MIGRATION_FAILED';
      throw failure;
    }
  }
}

// Applies what is pending, under the lock, and records each migration after its last statement
// succeeded. Stops at the first problem; nothing is changed if the plan has any.
async function applyMigrations(connection, { migrations = loadMigrations(), onStep = () => {} } = {}) {
  const [[lock]] = await connection.query('SELECT GET_LOCK(?, ?) AS got', [LOCK_NAME, LOCK_WAIT_SECONDS]);
  if (Number(lock?.got) !== 1) {
    const error = new Error('Another migration run holds the lock; try again when it has finished.');
    error.code = 'MIGRATION_LOCKED';
    throw error;
  }
  try {
    const { plan } = await migrationStatus(connection, migrations);
    if (plan.problems.length) {
      const error = new Error(`Migrations not applied:\n- ${plan.problems.join('\n- ')}`);
      error.code = 'MIGRATION_REFUSED';
      error.problems = plan.problems;
      throw error;
    }
    const [[who]] = await connection.query('SELECT CURRENT_USER() AS user');
    const appliedBy = String(who?.user || 'unknown').slice(0, 255);
    const done = [];
    for (const step of plan.steps) {
      if (step.action === 'create-ledger') {
        await connection.query(LEDGER_DDL);
        onStep({ action: 'create-ledger' });
        continue;
      }
      const started = Date.now();
      if (step.action === 'apply') await runStatements(connection, step.migration);
      const mode = step.action === 'baseline' ? 'baseline' : 'applied';
      await connection.query(
        `INSERT INTO ${LEDGER} (version, name, checksum_sha256, mode, applied_unix_ms, execution_ms, applied_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [step.migration.version, step.migration.name, step.migration.checksum, mode, Date.now(), Date.now() - started, appliedBy]
      );
      done.push({ version: step.migration.version, file: step.migration.file, mode });
      onStep({ action: mode, migration: step.migration, executionMs: Date.now() - started });
    }
    return { done, notes: plan.notes };
  } finally {
    await connection.query('SELECT RELEASE_LOCK(?)', [LOCK_NAME]).catch(() => {});
  }
}

module.exports = {
  LEDGER,
  LEDGER_DDL,
  MIGRATIONS_DIR,
  applyMigrations,
  baselineTables,
  checksum,
  lintMigration,
  loadMigrations,
  migrationStatus,
  planMigrations,
  readState,
  splitStatements
};
