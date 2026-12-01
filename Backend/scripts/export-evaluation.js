'use strict';

// The conversations visitors chose to share for the AtlasAI evaluation, on the server itself: the
// same records GET /evaluation/export/conversations/<id> returns, one conversation per JSON line (or
// one message per CSV row). Only conversations whose latest choice is 'shared' are read.
//
//   node scripts/export-evaluation.js [--since 2026-12-01] [--sample 100 --seed 7] [--csv] > shared.jsonl
//
// --sample N picks N conversations at random (seeded, so the same seed gives the same sample) after
// keeping every conversation with an answer rated 1 or 2 on any scale, so unsuccessful cases are
// never sampled away.

require('dotenv').config({ path: require('node:path').join(__dirname, '..', '.env'), quiet: true });
// Standard output carries the export, so every log line goes to standard error.
process.env.LOG_STREAM = 'stderr';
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
    const repository = new EvaluationFeedbackRepository(db);
    let conversations = [];
    let after = null;
    do {
      const page = await repository.listSharedConversationIds({ sinceUnixMs: since, after, limit: 1000 });
      for (const listed of page.conversations) {
        const conversation = await repository.getSharedConversation(listed.conversationId);
        if (conversation) conversations.push(conversation);
      }
      after = page.next;
    } while (after);

    const sample = option('sample') ? Number(option('sample')) : null;
    if (sample) {
      const low = (conversation) => conversation.messages.some((message) => message.feedback
        && [message.feedback.correctness, message.feedback.completeness, message.feedback.usefulness]
          .some((value) => value !== null && value <= 2));
      const kept = conversations.filter(low);
      const rest = conversations.filter((conversation) => !low(conversation));
      const random = seeded(option('seed', 1));
      for (let index = rest.length - 1; index > 0; index -= 1) {
        const other = Math.floor(random() * (index + 1));
        [rest[index], rest[other]] = [rest[other], rest[index]];
      }
      conversations = [...kept, ...rest.slice(0, Math.max(0, sample - kept.length))];
    }

    if (option('csv')) {
      const columns = ['conversationId', 'messageId', 'role', 'text', 'createdUnixMs', 'model', 'tools',
        'correctness', 'completeness', 'usefulness', 'comment', 'consentTextVersion'];
      process.stdout.write(`${columns.join(',')}\n`);
      for (const conversation of conversations) {
        for (const message of conversation.messages) {
          const row = {
            conversationId: conversation.conversationId,
            messageId: message.id,
            role: message.role,
            text: message.text,
            createdUnixMs: message.createdUnixMs,
            model: message.model ?? '',
            tools: (message.runs || []).map((run) => `${run.tool}:${run.status}`).join(' '),
            correctness: message.feedback?.correctness ?? '',
            completeness: message.feedback?.completeness ?? '',
            usefulness: message.feedback?.usefulness ?? '',
            comment: message.feedback?.comment ?? '',
            consentTextVersion: conversation.consentTextVersion
          };
          process.stdout.write(`${columns.map((column) => csvCell(row[column])).join(',')}\n`);
        }
      }
    } else {
      for (const conversation of conversations) process.stdout.write(`${JSON.stringify(conversation)}\n`);
    }
    process.stderr.write(`${conversations.length} shared conversations\n`);
  } finally {
    await db.end();
  }
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
