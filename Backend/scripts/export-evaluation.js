'use strict';

// The question and answer pairs visitors chose to share for the AtlasAI evaluation, with their
// ratings, as JSON lines (or CSV), for the team's independent assessment. Only rows whose consent
// is 'shared' are read; declined and withdrawn ones never leave the database.
//
//   node scripts/export-evaluation.js [--since 2026-12-01] [--sample 100 --seed 7] [--csv] > shared.jsonl
//
// --sample N picks N pairs at random (seeded, so the same seed gives the same sample) after
// keeping every pair a visitor rated 1 or 2 on any scale, so unsuccessful cases are never
// sampled away.

require('dotenv').config({ path: require('node:path').join(__dirname, '..', '.env'), quiet: true });
const { createDatabaseClient } = require('../src/database/client');
const { EvaluationFeedbackRepository } = require('../src/database/repositories/evaluationFeedback');

function option(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  return value === undefined || value.startsWith('--') ? true : value;
}

function seeded(seed) {
  let state = (Number(seed) || 1) >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

async function main() {
  const since = option('since') ? Date.parse(option('since')) : 0;
  if (Number.isNaN(since)) throw new Error('--since must be a date such as 2026-12-01');
  const db = await createDatabaseClient();
  try {
    let rows = await new EvaluationFeedbackRepository(db).listShared({ sinceUnixMs: since });
    const sample = option('sample') ? Number(option('sample')) : null;
    if (sample) {
      const low = (row) => [row.correctness, row.completeness, row.usefulness].some((value) => value !== null && value <= 2);
      const kept = rows.filter(low);
      const rest = rows.filter((row) => !low(row));
      const random = seeded(option('seed', 1));
      for (let index = rest.length - 1; index > 0; index -= 1) {
        const other = Math.floor(random() * (index + 1));
        [rest[index], rest[other]] = [rest[other], rest[index]];
      }
      rows = [...kept, ...rest.slice(0, Math.max(0, sample - kept.length))];
    }
    if (option('csv')) {
      const columns = ['feedbackId', 'conversationId', 'questionId', 'answerId', 'question', 'answer', 'answeredUnixMs',
        'correctness', 'completeness', 'usefulness', 'comment', 'consentTextVersion', 'sharedUnixMs', 'updatedUnixMs'];
      process.stdout.write(`${columns.join(',')}\n`);
      for (const row of rows) process.stdout.write(`${columns.map((column) => csvCell(row[column])).join(',')}\n`);
    } else {
      for (const row of rows) process.stdout.write(`${JSON.stringify(row)}\n`);
    }
    process.stderr.write(`${rows.length} shared pairs\n`);
  } finally {
    await db.end();
  }
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
