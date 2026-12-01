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
function fakeDb({ choices, messages, runs = [], events = [], calls = [], workspaces = [], artifacts = [], links = [] }) {
  const respond = async (sql, params = []) => {
    if (sql.includes('`evaluation_feedback` f')) {
      const rows = params.length ? choices.filter(r => r.conversation_public_id.equals(params[0])) : choices;
      return [rows.filter(r => choices.some(s => s.conversation_id === r.conversation_id && s.consent === 'shared'))];
    }
    if (sql.includes('FROM `atlasai`.`messages`')) return [messages.filter(m => m.conversation_id === params[0])];
    if (sql.includes('FROM `atlasai`.`runs` r') && sql.includes('LEFT JOIN')) return [runs.filter(r => r.conversation_id === params[0])];
    if (sql.includes('FROM `atlasai`.`run_events`')) return [events.filter(e => params[0].includes(e.run_id))];
    if (sql.includes('FROM `atlasai`.`inference_calls` ic')) return [calls.filter(c => c.conversation_id === params[0] || params.slice(1).includes(c.run_id))];
    if (sql.includes('FROM `atlasai`.`aso_workspaces`')) return [workspaces.filter(w => params.includes(w.id))];
    if (sql.includes('FROM `atlasai`.`aso_artifacts`')) return [artifacts.filter(a => params.includes(a.workspace_id))];
    if (sql.includes('FROM `atlasai`.`aso_artifact_links`')) return [links.filter(l => params.includes(l.workspace_id))];
    if (sql.includes('JOIN `atlasai`.`aso_workspaces` w')) {
      return [workspaces.filter(w => w.public_id.equals(params[1]) && runs.some(r => r.conversation_id === params[0] && r.workspace_id === w.id))
        .map(w => ({ public_id: w.public_id }))];
    }
    throw new Error(`unexpected query: ${sql}`);
  };
  return { execute: respond, query: respond };
}

function fixture() {
  const [a, b, c, ws] = [createUuidV7().bytes, createUuidV7().bytes, createUuidV7().bytes, createUuidV7().bytes];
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
  const message = (id, role, parent, call, text) => ({
    id, public_id: createUuidV7().bytes, conversation_id: 2, parent_message_id: parent,
    inference_call_id: call, role, content_text: text, created_unix_ms: id
  });
  const messages = [
    message(20, 'user', null, null, 'Where is ALB expressed?'), message(21, 'assistant', 20, 7, 'Liver.'),
    message(22, 'user', null, null, 'Rank the top liver genes'), message(23, 'assistant', 22, 8, 'Here is the study.'),
    message(24, 'user', null, null, 'Thanks'), message(25, 'assistant', 24, 9, 'Welcome.')
  ];
  const run = (id, request, response, tool, workspace, extra = {}) => ({
    id, public_id: createUuidV7().bytes, conversation_id: 2, request_message_id: request, response_message_id: response,
    inference_model_id: 1, model_config_key: 'model-x', tool_key: tool, tool_call_id: `call-${id}`, arguments_json: '{"gene":"ALB"}',
    preamble_text: 'Looking it up.', status: 'completed', step_count: 2, search_url: null, rows_found: 1, validation_passed: 1,
    attempts: 1, workspace_id: workspace, workspace_public_id: workspace ? ws : null, result_json: '{"rows":[1]}', summary_md: 'One gene.',
    error_message: null, started_unix_ms: 1000, completed_unix_ms: 3500, ...extra
  });
  const runs = [run(50, 20, 21, 'investigator_hpa', null), run(51, 22, 23, 'aso_hpa', 70)];
  const events = [
    { id: 1, run_id: 50, sequence_no: 1, event_kind: 'started', stage: 'search', label: 'Searching', message: 'ALB', url: null, visual: null, detail_json: null, created_unix_ms: 1001 },
    { id: 2, run_id: 51, sequence_no: 1, event_kind: 'progress', stage: 'measure', label: 'Measured', message: 'nTPM', url: null, visual: null, detail_json: '{"genes":10}', created_unix_ms: 1002 }
  ];
  const call = (id, conversation, runId, request, purpose, agent = null) => ({
    id, public_id: createUuidV7().bytes, conversation_id: conversation, run_id: runId, request_event_id: request, workspace_id: null,
    purpose, agent_key: agent, status: 'completed', streamed: 1, message_count: 3, tool_count: 0, tool_call_count: 0,
    finish_reason: 'stop', input_tokens: 100, cached_input_tokens: 0, output_tokens: 20, reasoning_tokens: 5, total_tokens: 120,
    first_token_latency_ms: 300, total_latency_ms: 900, cost_microusd: 42, credential_source: 'platform', model_selection: 'auto',
    error_status: null, error_code: null, error_message: null, started_unix_ms: 1000, finished_unix_ms: 1900, config_key: 'model-x'
  });
  const calls = [call(5, 2, null, 900, 'router'), call(7, 2, null, 900, 'answer'), call(6, null, 51, 901, 'agent', 'aso_hpa'),
    call(8, 2, null, 901, 'synthesis'), call(9, 2, null, 902, 'answer'), call(10, 2, null, null, 'manual')];
  const workspaces = [{ id: 70, public_id: ws, workflow_key: 'aso_hpa', status: 'completed', request_text: 'Rank liver genes',
    plan_json: '{"steps":["fetch","rank"]}', status_message: null, error_code: null, error_message: null, artifact_count: 2,
    created_unix_ms: 1000, started_unix_ms: 1000, finished_unix_ms: 3000 }];
  const artifacts = [
    { id: 80, public_id: createUuidV7().bytes, workspace_id: 70, kind: 'dataset', type_key: 'rows', format: 'json', name: 'liver rows', producer_key: 'fetch', purpose: 'input', content_type: 'application/json', size_bytes: 10, sha256: Buffer.alloc(32, 1), created_unix_ms: 1 },
    { id: 81, public_id: createUuidV7().bytes, workspace_id: 70, kind: 'figure', type_key: 'bar', format: 'png', name: 'top genes', producer_key: 'chart', purpose: 'figure', content_type: 'image/png', size_bytes: 20, sha256: null, created_unix_ms: 2 }
  ];
  const links = [{ workspace_id: 70, artifact_id: 81, related_artifact_id: 80, relation: 'rendered_from', ordinal: 0 }];
  return { a, b, c, ws, db: fakeDb({ choices, messages, runs, events, calls, workspaces, artifacts, links }) };
}

test('the latest choice decides; a shared conversation comes back whole with runs, steps, model calls and its study', async () => {
  const { a, b, c, ws, db } = fixture();
  const repository = new EvaluationFeedbackRepository(db);

  const listed = await repository.listSharedConversationIds();
  assert.deepEqual(listed.conversations.map(x => x.conversationId), [uuidBufferToString(b)]);
  assert.equal(await repository.getSharedConversation(uuidBufferToString(a)), null);
  assert.equal(await repository.getSharedConversation(uuidBufferToString(c)), null);

  const full = await repository.getSharedConversation(uuidBufferToString(b));
  assert.equal(full.messages.length, 6);
  const [q1, a1, q2, a2, , a3] = full.messages;
  assert.deepEqual(q1.modelCalls.map(call => call.purpose), ['router', 'answer']);
  assert.deepEqual(q1.modelCalls[0].tokens, { input: 100, cachedInput: 0, output: 20, reasoning: 5, total: 120 });
  assert.equal(q1.runs[0].tool, 'investigator_hpa');
  assert.deepEqual(q1.runs[0].arguments, { gene: 'ALB' });
  assert.deepEqual(q1.runs[0].result, { rows: [1] });
  assert.equal(q1.runs[0].durationMs, 2500);
  assert.deepEqual(q1.runs[0].steps.map(step => step.label), ['Searching']);
  assert.deepEqual(q2.modelCalls.map(call => call.purpose), ['agent', 'synthesis']);
  assert.deepEqual(q2.runs[0].steps[0].detail, { genes: 10 });
  assert.equal(q2.runs[0].workspace.workspaceId, uuidBufferToString(ws));
  assert.deepEqual(q2.runs[0].workspace.plan, { steps: ['fetch', 'rank'] });
  assert.deepEqual(q2.runs[0].workspace.artifacts.map(x => x.name), ['liver rows', 'top genes']);
  assert.equal(q2.runs[0].workspace.artifacts[1].madeFrom[0].artifactId, q2.runs[0].workspace.artifacts[0].artifactId);
  assert.equal(a1.feedback.consent, 'declined');
  assert.deepEqual([a2.feedback.correctness, a2.feedback.comment], [2, 'missed ALB']);
  assert.equal(a3.feedback, null);
  assert.equal(a2.inReplyTo, q2.id);
  assert.deepEqual(full.otherModelCalls.map(call => call.purpose), ['manual']);

  assert.equal(await repository.sharedWorkspace(uuidBufferToString(b), uuidBufferToString(ws)), uuidBufferToString(ws));
  assert.equal(await repository.sharedWorkspace(uuidBufferToString(a), uuidBufferToString(ws)), null);
  assert.equal(await repository.sharedWorkspace(uuidBufferToString(b), uuidBufferToString(createUuidV7().bytes)), null);
});

test('a shared study workspace downloads as .tar.gz without scratch; any other workspace is 404', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const zlib = require('node:zlib');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-export-'));
  const uuid = uuidBufferToString(createUuidV7().bytes);
  fs.mkdirSync(path.join(root, uuid, 'artifacts'), { recursive: true });
  fs.mkdirSync(path.join(root, uuid, 'scratch'));
  fs.writeFileSync(path.join(root, uuid, 'events.ndjson'), '{"seq":0}\n');
  fs.writeFileSync(path.join(root, uuid, 'artifacts', 'figure.png'), 'png');
  fs.writeFileSync(path.join(root, uuid, 'scratch', 'tmp.txt'), 'tmp');
  const repository = { sharedWorkspace: async (conversation, workspace) => (workspace === uuid ? uuid : null) };
  try {
    await serve(createRouter({ evaluationFeedback: repository, secret: SECRET, workspaceRoot: root }), async (base) => {
      const ok = await fetch(`${base}/conversations/c/workspaces/${uuid}/download`, auth);
      assert.equal(ok.status, 200);
      assert.equal(ok.headers.get('content-type'), 'application/gzip');
      const tar = zlib.gunzipSync(Buffer.from(await ok.arrayBuffer())).toString('latin1');
      assert.ok(tar.includes('events.ndjson'));
      assert.ok(tar.includes('artifacts/figure.png'));
      assert.ok(!tar.includes('scratch'));
      const other = await fetch(`${base}/conversations/c/workspaces/${uuidBufferToString(createUuidV7().bytes)}/download`, auth);
      assert.equal(other.status, 404);
      assert.equal((await fetch(`${base}/conversations/c/workspaces/${uuid}/download`)).status, 401);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
