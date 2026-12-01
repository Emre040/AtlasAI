'use strict';

// Database migrations without a database (the MySQL cases are in tests/integration).

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  baselineTables,
  lintMigration,
  loadMigrations,
  planMigrations,
  splitStatements
} = require('../../src/database/migrations');

const schema = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'database', 'schema.sql'), 'utf8');

test('statements split on semicolons outside quotes, names and comments', () => {
  const statements = splitStatements(`
    -- a comment; with a semicolon
    CREATE TABLE \`atlasai\`.\`t\` (\`a\` INT COMMENT 'path only; no query', \`b;c\` INT); # trailing; comment
    /* block; comment */ INSERT INTO \`atlasai\`.\`t\` VALUES (1, 'it''s; fine', "x;y", 'back\\'slash;');
  `);
  assert.equal(statements.length, 2);
  assert.match(statements[0].sql, /^CREATE TABLE/);
  assert.match(statements[1].sql, /'it''s; fine'/);
  assert.doesNotMatch(statements[0].masked, /path only/);
  assert.throws(() => splitStatements("SELECT 'unterminated"), /Unterminated/);
});

test('a migration may only add: dropping, deleting, rewriting and renaming are refused', () => {
  const refused = [
    'DROP TABLE `atlasai`.`x`',
    'ALTER TABLE `atlasai`.`x` DROP COLUMN `y`',
    'ALTER TABLE `atlasai`.`x` DROP `y`',
    'TRUNCATE `atlasai`.`x`',
    'DELETE FROM `atlasai`.`x` WHERE id = 1',
    'UPDATE `atlasai`.`x` SET y = 1',
    'RENAME TABLE `atlasai`.`x` TO `atlasai`.`z`',
    'REPLACE INTO `atlasai`.`x` VALUES (1)',
    'ALTER TABLE `atlasai`.`x` MODIFY `y` INT',
    'ALTER TABLE `atlasai`.`x` CHANGE `y` `z` INT',
    'DROP DATABASE `atlasai`'
  ];
  for (const sql of refused) assert.equal(lintMigration(`${sql};`).length, 1, sql);

  const allowed = [
    'CREATE TABLE IF NOT EXISTS `atlasai`.`x` (`id` INT, FOREIGN KEY (`id`) REFERENCES `atlasai`.`y` (`id`) ON UPDATE RESTRICT ON DELETE RESTRICT)',
    'ALTER TABLE `atlasai`.`x` ADD COLUMN `y` INT NULL',
    "CREATE TABLE `atlasai`.`x` (`a` INT COMMENT 'never DROP or DELETE FROM this')",
    'CREATE INDEX `idx_x` ON `atlasai`.`x` (`a`)'
  ];
  for (const sql of allowed) assert.deepEqual(lintMigration(`${sql};`), [], sql);

  // The baseline may set the prices of the catalog rows it inserts itself, nothing else.
  assert.deepEqual(lintMigration('UPDATE `atlasai`.`inference_models` SET x = 1;', { baseline: true }), []);
  assert.equal(lintMigration('DROP TABLE `atlasai`.`x`;', { baseline: true }).length, 1);
});

test('the repository migrations are numbered without gaps, start with the baseline and all pass', () => {
  const migrations = loadMigrations();
  assert.deepEqual(migrations.map(m => m.version), migrations.map((_, i) => i + 1));
  assert.equal(migrations[0].file, '0001_baseline.sql');
  for (const migration of migrations.slice(1)) {
    for (const statement of splitStatements(migration.sql)) {
      if (/^CREATE TABLE/i.test(statement.sql)) assert.match(statement.sql, /^CREATE TABLE IF NOT EXISTS/i, `${migration.file} creates only if absent`);
    }
  }
});

test('schema.sql has exactly the tables the migrations create', () => {
  const fromMigrations = new Set();
  for (const migration of loadMigrations()) {
    for (const table of baselineTables(migration.sql).keys()) fromMigrations.add(table);
  }
  const fromSchema = new Set([...schema.matchAll(/^CREATE TABLE\s+`atlasai`\.`([^`]+)`/gm)].map(m => m[1]));
  assert.deepEqual([...fromMigrations].sort(), [...fromSchema].sort());
});

function tablesFrom(sql) {
  const map = new Map();
  for (const [table, columns] of baselineTables(sql)) map.set(table, new Set(columns));
  return map;
}

test('an empty database runs every migration; a baseline database records the baseline and runs the rest', () => {
  const migrations = loadMigrations();
  const empty = planMigrations(migrations, { ledger: null, tables: new Map() });
  assert.deepEqual(empty.problems, []);
  assert.deepEqual(empty.steps.map(s => s.action === 'create-ledger' ? 'ledger' : `${s.action}:${s.migration.version}`),
    ['ledger', ...migrations.map(m => `apply:${m.version}`)]);

  const existing = planMigrations(migrations, { ledger: null, tables: tablesFrom(migrations[0].sql) });
  assert.deepEqual(existing.problems, []);
  assert.deepEqual(existing.steps.map(s => s.action === 'create-ledger' ? 'ledger' : `${s.action}:${s.migration.version}`),
    ['ledger', 'baseline:1', ...migrations.slice(1).map(m => `apply:${m.version}`)]);
});

test('a partial or older database is refused, and so is a ledger that does not match the files', () => {
  const migrations = loadMigrations();
  const baseline = tablesFrom(migrations[0].sql);

  const partial = new Map([...baseline].slice(0, 3));
  assert.match(planMigrations(migrations, { ledger: null, tables: partial }).problems[0], /not the whole baseline/);

  const older = new Map(baseline);
  older.set('messages', new Set([...baseline.get('messages')].filter(column => column !== 'inference_call_id')));
  assert.match(planMigrations(migrations, { ledger: null, tables: older }).problems[0], /lacks baseline columns inference_call_id/);

  const row = (migration, checksum = migration.checksum) => ({ version: migration.version, checksum_sha256: checksum, mode: 'applied' });
  const upToDate = planMigrations(migrations, { ledger: migrations.map(m => row(m)), tables: baseline });
  assert.deepEqual(upToDate.steps, []);
  assert.deepEqual(upToDate.problems, []);

  const edited = planMigrations(migrations, { ledger: [row(migrations[0], 'f'.repeat(64))], tables: baseline });
  assert.match(edited.problems[0], /was changed after it ran/);

  const unknown = planMigrations(migrations, { ledger: [...migrations.map(m => row(m)), { version: 99, checksum_sha256: 'x', mode: 'applied' }], tables: baseline });
  assert.match(unknown.problems[0], /migration 99, which this code does not have/);
});
