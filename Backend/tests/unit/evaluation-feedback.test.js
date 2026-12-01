'use strict';

// The optional evaluation prompt (Nature Methods revision, 30 Nov 2026): a visitor's consent to
// share one question and answer, with ratings, through /evaluation/feedback.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const { createRouter } = require('../../src/http/routes/evaluation');
const { feedbackInput, FeedbackInputError } = require('../../src/database/repositories/evaluationFeedback');

const ANSWER = '01a22f92-d3dc-790c-91cd-4ef098e84966';

test('only a shared choice keeps ratings and a comment; every other choice clears them', () => {
  assert.deepEqual(feedbackInput({ consent: 'shared', ratings: { correctness: 4, completeness: '3', usefulness: null }, comment: '  missing liver cells ' }), {
    consent: 'shared', correctness: 4, completeness: 3, usefulness: null, comment: 'missing liver cells'
  });
  for (const consent of ['declined', 'withdrawn']) {
    assert.deepEqual(feedbackInput({ consent, ratings: { correctness: 5 }, comment: 'x' }), {
      consent, correctness: null, completeness: null, usefulness: null, comment: null
    });
  }
  for (const body of [{ consent: 'maybe' }, { consent: 'shared', ratings: { correctness: 6 } }, { consent: 'shared', ratings: { usefulness: 2.5 } },
    { consent: 'shared', comment: 'x'.repeat(2001) }]) {
    assert.throws(() => feedbackInput(body), FeedbackInputError);
  }
});

function withApp(evaluationFeedback, run) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = { visitorId: 7 }; next(); });
  app.use('/evaluation', createRouter({ evaluationFeedback }));
  const server = http.createServer(app);
  return new Promise((resolve, reject) => server.listen(0, '127.0.0.1', async () => {
    try { await run(`http://127.0.0.1:${server.address().port}`); resolve(); } catch (error) { reject(error); } finally { server.close(); }
  }));
}

test('a visitor reads and saves the choice for an answer in their own conversation only', async () => {
  const saved = [];
  const repository = {
    async ownedAnswer(messageId, visitorId) { return messageId === ANSWER && visitorId === 7 ? { id: 11, conversation_id: 3 } : null; },
    async get() { return null; },
    async save(messageId, visitorId, input) {
      if (messageId !== ANSWER) return null;
      saved.push([messageId, visitorId, input]);
      return { messageId, consent: input.consent };
    }
  };
  await withApp(repository, async (origin) => {
    const read = await fetch(`${origin}/evaluation/feedback?messageId=${ANSWER}`);
    assert.equal(read.status, 200);
    assert.deepEqual(await read.json(), { feedback: null });
    assert.equal((await fetch(`${origin}/evaluation/feedback?messageId=01a22f92-0000-7000-8000-000000000000`)).status, 404);
    assert.equal((await fetch(`${origin}/evaluation/feedback`)).status, 400);
    const put = (body) => fetch(`${origin}/evaluation/feedback`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await put({ messageId: ANSWER, consent: 'shared', ratings: { correctness: 4 } })).status, 200);
    assert.equal((await put({ messageId: ANSWER, consent: 'nope' })).status, 400);
    assert.equal((await put({ messageId: '01a22f92-0000-7000-8000-000000000000', consent: 'declined' })).status, 404);
  });
  assert.deepEqual(saved, [[ANSWER, 7, { consent: 'shared', correctness: 4, completeness: null, usefulness: null, comment: null }]]);
});

test('the schema keeps one row per answer, ratings 1 to 5, and ratings only on a shared row', () => {
  const schema = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'database', 'schema.sql'), 'utf8');
  const start = schema.indexOf('CREATE TABLE `atlasai`.`evaluation_feedback`');
  assert.notEqual(start, -1);
  const table = schema.slice(start, schema.indexOf('\n) ENGINE=', start));
  assert.match(table, /UNIQUE KEY `uq_evaluation_feedback_answer` \(`assistant_message_id`\)/);
  assert.match(table, /`consent` ENUM\('shared','declined','withdrawn'\) NOT NULL/);
  assert.match(table, /BETWEEN 1 AND 5/);
  assert.match(table, /`consent` = 'shared'\s+OR \(`correctness` IS NULL AND `completeness` IS NULL AND `usefulness` IS NULL AND `comment_text` IS NULL\)/);
  // Existing databases get the table from migration 0002, which must add it and nothing else.
  const migration = fs.readFileSync(path.join(__dirname, '..', '..', 'migrations', '0002_evaluation_feedback.sql'), 'utf8');
  assert.match(migration, /CREATE TABLE IF NOT EXISTS `atlasai`\.`evaluation_feedback`/);
  assert.equal((migration.match(/^CREATE /gm) || []).length, 1);
});
