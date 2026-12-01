'use strict';

// Deleting a conversation (GDPR erasure): the owner only, everything that holds its text, in an
// order the RESTRICT foreign keys accept, in one transaction.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const { ConversationRepository } = require('../../src/database/repositories/conversations');
const { createRouter } = require('../../src/http/routes/conversations');

const CONVERSATION = '01a22f92-d3dc-790c-91cd-4ef098e84966';

function fakeDb({ owned = true } = {}) {
  const statements = [];
  let inTransaction = false;
  const tx = {
    execute: async (sql, params) => {
      assert.ok(inTransaction, 'every statement runs inside the transaction');
      statements.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
      if (/^SELECT id FROM/.test(sql.trim())) return [owned ? [{ id: 42 }] : []];
      return [{ affectedRows: 2 }];
    }
  };
  return {
    statements,
    db: {
      transaction: async work => {
        inTransaction = true;
        try { return await work(tx); } finally { inTransaction = false; }
      }
    }
  };
}

test('the rows go child first: feedback, call links, calls, run events, runs, answers, questions, conversation', async () => {
  const { db, statements } = fakeDb();
  const removed = await new ConversationRepository(db).deleteOwned(CONVERSATION, 7);
  const order = statements.map(s => {
    if (s.sql.startsWith('SELECT')) return 'find';
    if (s.sql.startsWith('UPDATE')) return 'unlink calls';
    return s.sql.match(/DELETE \w* ?FROM `atlasai`\.`([a-z_]+)`/)[1] + (/role = 'assistant'/.test(s.sql) ? ':answers' : '');
  });
  assert.deepEqual(order, [
    'find', 'evaluation_feedback', 'unlink calls', 'inference_calls', 'run_events', 'runs',
    'messages:answers', 'messages', 'conversations'
  ]);
  assert.match(statements[0].sql, /WHERE public_id = \? AND visitor_id = \? LIMIT 1 FOR UPDATE/);
  assert.equal(statements[0].params[1], 7);
  assert.ok(statements.slice(1).every(s => s.params.every(param => param === 42)), 'every delete is bound to the owned conversation');
  assert.deepEqual(Object.keys(removed), ['evaluationFeedback', 'inferenceCalls', 'runEvents', 'runs', 'answers', 'questions', 'conversations']);
});

test('a conversation of someone else is not touched', async () => {
  const { db, statements } = fakeDb({ owned: false });
  assert.equal(await new ConversationRepository(db).deleteOwned(CONVERSATION, 8), null);
  assert.equal(statements.length, 1);
});

function serve(conversations, run) {
  const app = express();
  app.use((req, _res, next) => { req.auth = { visitorId: 7 }; next(); });
  app.use('/conversations', createRouter({ conversations, runs: {} }));
  const server = http.createServer(app);
  return new Promise((resolve, reject) => server.listen(0, '127.0.0.1', async () => {
    try { await run(`http://127.0.0.1:${server.address().port}`); resolve(); } catch (error) { reject(error); } finally { server.close(); }
  }));
}

test('DELETE /conversations answers what went, 404 for a conversation that is not the visitor\'s, 400 without an id', async () => {
  const calls = [];
  const conversations = {
    deleteOwned: async (id, visitorId) => {
      calls.push([id, visitorId]);
      return id === CONVERSATION ? { questions: 1, answers: 1, conversations: 1 } : null;
    }
  };
  await serve(conversations, async base => {
    const deleted = await fetch(`${base}/conversations?conversationId=${CONVERSATION}`, { method: 'DELETE' });
    assert.equal(deleted.status, 200);
    assert.deepEqual(await deleted.json(), { deleted: true, conversationId: CONVERSATION, removed: { questions: 1, answers: 1, conversations: 1 } });
    const other = await fetch(`${base}/conversations?conversationId=01a22f92-d3dc-790c-91cd-000000000000`, { method: 'DELETE' });
    assert.equal(other.status, 404);
    const missing = await fetch(`${base}/conversations`, { method: 'DELETE' });
    assert.equal(missing.status, 400);
  });
  assert.deepEqual(calls.map(call => call[1]), [7, 7]);
});
