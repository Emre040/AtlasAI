'use strict';

// The research export: two read-only endpoints behind one bearer token, and the rule that only a
// conversation whose latest evaluation choice is 'shared' can be read through them.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const { createRouter, decodeCursor, encodeCursor } = require('../../src/http/routes/evaluationExport');
const { EvaluationFeedbackRepository } = require('../../src/database/repositories/evaluationFeedback');
const { createUuidV7, uuidBufferToString } = require('../../src/shared/ids');

const SECRET = 'a'.repeat(64);

function serve(router, run) {
  const app = express();
  app.use('/evaluation/export', router);
  const server = http.createServer(app);
  const quiet = process.stderr.write;
  process.stderr.write = () => true;
  return new Promise((resolve, reject) => server.listen(0, '127.0.0.1', async () => {
    try { await run(`http://127.0.0.1:${server.address().port}/evaluation/export`); resolve(); } catch (error) { reject(error); } finally {
      process.stderr.write = quiet;
      server.close();
    }
  }));
}

const auth = { headers: { authorization: `Bearer ${SECRET}` } };

test('without the secret file both endpoints do not exist, and a wrong or missing token is refused', async () => {
  const repository = { listSharedConversationIds: async () => ({ conversations: [], next: null }), getSharedConversation: async () => null };
  await serve(createRouter({ evaluationFeedback: repository, secret: null }), async (base) => {
    assert.equal((await fetch(`${base}/conversations`, auth)).status, 404);
  });
  await serve(createRouter({ evaluationFeedback: repository, secret: SECRET }), async (base) => {
    assert.equal((await fetch(`${base}/conversations`)).status, 401);
    assert.equal((await fetch(`${base}/conversations`, { headers: { authorization: `Bearer ${'b'.repeat(64)}` } })).status, 401);
    assert.equal((await fetch(`${base}/conversations/0192f0a0-0000-7000-8000-000000000000`)).status, 401);
  });
});

test('the list pages through shared conversation ids and checks its parameters', async () => {
  const calls = [];
  const repository = {
    listSharedConversationIds: async (options) => {
      calls.push(options);
      return { conversations: [{ conversationId: 'c-1', title: 'ALB', sharedUnixMs: 5, consentTextVersion: 'v' }], next: { sharedUnixMs: 5, conversationId: 9 } };
    }
  };
  await serve(createRouter({ evaluationFeedback: repository, secret: SECRET }), async (base) => {
    const first = await fetch(`${base}/conversations?since=2026-12-01&limit=1`, auth);
    assert.equal(first.status, 200);
    const body = await first.json();
    assert.deepEqual(body.conversations.map(c => c.conversationId), ['c-1']);
    assert.deepEqual(decodeCursor(body.nextCursor), { sharedUnixMs: 5, conversationId: 9 });
    assert.equal(calls[0].sinceUnixMs, Date.parse('2026-12-01'));
    assert.equal(calls[0].limit, 1);
    await fetch(`${base}/conversations?cursor=${body.nextCursor}`, auth);
    assert.deepEqual(calls[1].after, { sharedUnixMs: 5, conversationId: 9 });
    assert.equal((await fetch(`${base}/conversations?limit=0`, auth)).status, 400);
    assert.equal((await fetch(`${base}/conversations?since=nope`, auth)).status, 400);
    assert.equal((await fetch(`${base}/conversations?cursor=%%%`, auth)).status, 400);
  });
  assert.equal(encodeCursor({ sharedUnixMs: 1, conversationId: 2 }), Buffer.from('[1,2]').toString('base64url'));
});

test('one conversation is returned in full only when shared; anything else is 404', async () => {
  const shared = { conversationId: '0192f0a0-0000-7000-8000-000000000001', messages: [{ role: 'user' }] };
  const repository = { getSharedConversation: async (id) => (id === shared.conversationId ? shared : null) };
  await serve(createRouter({ evaluationFeedback: repository, secret: SECRET }), async (base) => {
    const ok = await fetch(`${base}/conversations/${shared.conversationId}`, auth);
    assert.equal(ok.status, 200);
    assert.deepEqual((await ok.json()).conversation, shared);
    const other = await fetch(`${base}/conversations/0192f0a0-0000-7000-8000-000000000002`, auth);
    assert.equal(other.status, 404);
    assert.deepEqual(await other.json(), { error: 'not_shared' });
  });
});

// A database that answers the repository's queries from fixed rows.
function fakeDb({ choices, messages, runs, calls }) {
  const executed = [];
  return {
    executed,
    execute: async (sql, params = []) => {
      executed.push(sql);
      if (sql.includes('`evaluation_feedback` f')) {
        const rows = params.length ? choices.filter(r => r.conversation_public_id.equals(params[0])) : choices;
        return [rows.filter(r => choices.some(s => s.conversation_id === r.conversation_id && s.consent === 'shared'))];
      }
      if (sql.includes('FROM `atlasai`.`messages`')) return [messages.filter(m => m.conversation_id === params[0])];
      if (sql.includes('FROM `atlasai`.`runs`')) return [runs.filter(r => r.conversation_id === params[0])];
      if (sql.includes('FROM `atlasai`.`inference_calls`')) return [calls.filter(c => params.includes(c.id))];
      throw new Error(`unexpected query: ${sql}`);
    }
  };
}

test('the latest choice decides; a shared conversation comes back whole, with runs, models and ratings', async () => {
  const [a, b, c] = [createUuidV7().bytes, createUuidV7().bytes, createUuidV7().bytes];
  const choice = (id, conversation, publicId, answer, consent, updated, extra = {}) => ({
    id, conversation_id: conversation, conversation_public_id: publicId, title: `t${conversation}`, conversation_created_unix_ms: 1,
    assistant_message_id: answer, consent, consent_text_version: '2026-12-01.2', correctness: null, completeness: null,
    usefulness: null, comment_text: null, created_unix_ms: updated, updated_unix_ms: updated, ...extra
  });
  const choices = [
    choice(1, 1, a, 11, 'shared', 100), choice(2, 1, a, 13, 'declined', 200),
    choice(3, 2, b, 21, 'declined', 100), choice(4, 2, b, 23, 'shared', 200, { correctness: 2, comment_text: 'missed ALB' }),
    choice(5, 3, c, 31, 'shared', 100), choice(6, 3, c, 31, 'withdrawn', 300)
  ];
  const message = (id, conversation, role, parent, call, text) => ({
    id, public_id: createUuidV7().bytes, conversation_id: conversation, parent_message_id: parent,
    inference_call_id: call, role, content_text: text, created_unix_ms: id
  });
  const messages = [
    message(20, 2, 'user', null, null, 'Where is ALB expressed?'), message(21, 2, 'assistant', 20, 7, 'Liver.'),
    message(22, 2, 'user', null, null, 'And in blood?'), message(23, 2, 'assistant', 22, 8, 'Plasma.'),
    message(24, 2, 'user', null, null, 'Thanks'), message(25, 2, 'assistant', 24, 8, 'Welcome.')
  ];
  const runs = [{ conversation_id: 2, request_message_id: 20, tool_key: 'investigator_hpa', status: 'completed', rows_found: 1,
    error_message: null, started_unix_ms: 1000, completed_unix_ms: 3500, config_key: 'model-x' }];
  const calls = [{ id: 7, config_key: 'model-x' }, { id: 8, config_key: 'model-y' }];
  const db = fakeDb({ choices, messages, runs, calls });
  const repository = new EvaluationFeedbackRepository(db);

  const listed = await repository.listSharedConversationIds();
  assert.deepEqual(listed.conversations.map(x => x.conversationId), [uuidBufferToString(b)]);

  assert.equal(await repository.getSharedConversation(uuidBufferToString(a)), null);
  assert.equal(await repository.getSharedConversation(uuidBufferToString(c)), null);

  const full = await repository.getSharedConversation(uuidBufferToString(b));
  assert.equal(full.messages.length, 6);
  assert.deepEqual(full.messages[0].runs, [{ tool: 'investigator_hpa', status: 'completed', model: 'model-x', rowsFound: 1, error: null, durationMs: 2500 }]);
  assert.equal(full.messages[1].feedback.consent, 'declined');
  assert.equal(full.messages[3].model, 'model-y');
  assert.deepEqual([full.messages[3].feedback.correctness, full.messages[3].feedback.comment], [2, 'missed ALB']);
  assert.equal(full.messages[5].feedback, null);
  assert.equal(full.messages[3].inReplyTo, full.messages[2].id);
});
