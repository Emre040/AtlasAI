'use strict';

const {
  createUuidV7,
  uuidBufferToString,
  uuidStringToBuffer
} = require('../../shared/ids');
const { RunRepository } = require('./runs');

// A visitor's consent to share a conversation for evaluation, given under one of its answers, with
// the visitor's own ratings of that answer (schema.sql `evaluation_feedback`). The conversation's
// latest choice decides: 'shared' makes the whole conversation readable by the research export, and
// a later decline or withdrawal takes it out again. Only the owner of the conversation can read or
// change the row of one of its answers.

const FEEDBACK = '`atlasai`.`evaluation_feedback`';
const MESSAGES = '`atlasai`.`messages`';
const CONVERSATIONS = '`atlasai`.`conversations`';
const RUNS = '`atlasai`.`runs`';
const INFERENCE_CALLS = '`atlasai`.`inference_calls`';
const INFERENCE_MODELS = '`atlasai`.`inference_models`';
const WORKSPACES = '`atlasai`.`aso_workspaces`';
const ARTIFACTS = '`atlasai`.`aso_artifacts`';
const ARTIFACT_LINKS = '`atlasai`.`aso_artifact_links`';

function parseJson(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return value; }
  }
  return value;
}

function count(value) {
  return value === null || value === undefined ? null : Number(value);
}

function marks(list) {
  return list.map(() => '?').join(', ');
}

// One model call as the export shows it: what it was for, the model, tokens, time, cost and errors.
// AtlasAI stores no prompt or reply text for these calls, only these measurements.
function toModelCall(row) {
  return {
    id: uuidBufferToString(row.public_id),
    purpose: row.purpose,
    agent: row.agent_key ?? null,
    model: row.config_key,
    status: row.status,
    streamed: Number(row.streamed) === 1,
    messages: count(row.message_count),
    tools: count(row.tool_count),
    toolCalls: count(row.tool_call_count),
    finishReason: row.finish_reason ?? null,
    tokens: {
      input: count(row.input_tokens),
      cachedInput: count(row.cached_input_tokens),
      output: count(row.output_tokens),
      reasoning: count(row.reasoning_tokens),
      total: count(row.total_tokens)
    },
    firstTokenMs: count(row.first_token_latency_ms),
    totalMs: count(row.total_latency_ms),
    costMicroUsd: count(row.cost_microusd),
    credentialSource: row.credential_source,
    modelSelection: row.model_selection,
    error: row.error_status === null && row.error_code === null && row.error_message === null ? null
      : { status: count(row.error_status), code: row.error_code ?? null, message: row.error_message ?? null },
    startedUnixMs: Number(row.started_unix_ms),
    finishedUnixMs: count(row.finished_unix_ms)
  };
}

const CONSENTS = new Set(['shared', 'declined', 'withdrawn']);
const RATINGS = ['correctness', 'completeness', 'usefulness'];
const MAX_COMMENT_CHARS = 2000;
// The wording of the consent the page shows; a new wording gets a new version, so every row
// says which text its visitor agreed to.
const CONSENT_TEXT_VERSION = '2026-12-01.2';

class FeedbackInputError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function rating(value, name) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 5) throw new FeedbackInputError(`invalid_${name}`);
  return parsed;
}

// The visitor's choice, checked: consent, and when shared the three ratings and a comment.
function feedbackInput(body) {
  const consent = String(body?.consent || '').trim();
  if (!CONSENTS.has(consent)) throw new FeedbackInputError('invalid_consent');
  if (consent !== 'shared') {
    return { consent, correctness: null, completeness: null, usefulness: null, comment: null };
  }
  const ratings = body?.ratings && typeof body.ratings === 'object' ? body.ratings : {};
  const comment = body?.comment === undefined || body?.comment === null ? '' : String(body.comment);
  if (comment.length > MAX_COMMENT_CHARS) throw new FeedbackInputError('comment_too_long');
  return {
    consent,
    correctness: rating(ratings.correctness, 'correctness'),
    completeness: rating(ratings.completeness, 'completeness'),
    usefulness: rating(ratings.usefulness, 'usefulness'),
    comment: comment.trim() ? comment.trim() : null
  };
}

function toFeedback(row) {
  if (!row) return null;
  return {
    id: uuidBufferToString(row.public_id),
    messageId: uuidBufferToString(row.message_public_id),
    consent: row.consent,
    consentTextVersion: row.consent_text_version,
    ratings: {
      correctness: row.correctness === null ? null : Number(row.correctness),
      completeness: row.completeness === null ? null : Number(row.completeness),
      usefulness: row.usefulness === null ? null : Number(row.usefulness)
    },
    comment: row.comment_text ?? null,
    createdUnixMs: Number(row.created_unix_ms),
    updatedUnixMs: Number(row.updated_unix_ms)
  };
}

class EvaluationFeedbackRepository {
  constructor(db) {
    this.db = db;
  }

  // The answer behind a public message id, when it is an assistant message of a conversation
  // the visitor owns; null otherwise.
  async ownedAnswer(messagePublicId, visitorId) {
    const [rows] = await this.db.execute(
      `SELECT m.id, m.conversation_id
         FROM ${MESSAGES} m
         JOIN ${CONVERSATIONS} c ON c.id = m.conversation_id
        WHERE m.public_id = ? AND m.role = 'assistant' AND c.visitor_id = ?
        LIMIT 1`,
      [uuidStringToBuffer(messagePublicId), visitorId]
    );
    return rows[0] || null;
  }

  async get(messagePublicId, visitorId) {
    const [rows] = await this.db.execute(
      `SELECT f.public_id, f.consent, f.consent_text_version, f.correctness, f.completeness,
              f.usefulness, f.comment_text, f.created_unix_ms, f.updated_unix_ms,
              m.public_id AS message_public_id
         FROM ${FEEDBACK} f
         JOIN ${MESSAGES} m ON m.id = f.assistant_message_id
        WHERE m.public_id = ? AND f.visitor_id = ?
        LIMIT 1`,
      [uuidStringToBuffer(messagePublicId), visitorId]
    );
    return toFeedback(rows[0]);
  }

  // Records the visitor's choice for one answer; a later choice replaces the earlier one.
  async save(messagePublicId, visitorId, input) {
    const answer = await this.ownedAnswer(messagePublicId, visitorId);
    if (!answer) return null;
    const now = Date.now();
    await this.db.execute(
      `INSERT INTO ${FEEDBACK}
         (public_id, visitor_id, conversation_id, assistant_message_id, consent, consent_text_version,
          correctness, completeness, usefulness, comment_text, created_unix_ms, updated_unix_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         consent = VALUES(consent),
         consent_text_version = VALUES(consent_text_version),
         correctness = VALUES(correctness),
         completeness = VALUES(completeness),
         usefulness = VALUES(usefulness),
         comment_text = VALUES(comment_text),
         updated_unix_ms = VALUES(updated_unix_ms),
         revision = revision + 1`,
      [
        createUuidV7().bytes, visitorId, answer.conversation_id, answer.id,
        input.consent, CONSENT_TEXT_VERSION, input.correctness, input.completeness, input.usefulness,
        input.comment, now, now
      ]
    );
    return this.get(messagePublicId, visitorId);
  }

  // Every conversation's latest evaluation choice, keeping those whose latest choice is 'shared'
  // (a later decline or withdrawal takes a conversation out again), oldest decision first.
  async sharedDecisions({ conversationPublicId = null } = {}) {
    const filter = conversationPublicId ? 'AND c.public_id = ?' : '';
    const [choices] = await this.db.execute(
      `SELECT f.id, f.conversation_id, f.assistant_message_id, f.consent, f.consent_text_version,
              f.correctness, f.completeness, f.usefulness, f.comment_text, f.created_unix_ms, f.updated_unix_ms,
              c.public_id AS conversation_public_id, c.title, c.created_unix_ms AS conversation_created_unix_ms
         FROM ${FEEDBACK} f
         JOIN ${CONVERSATIONS} c ON c.id = f.conversation_id
        WHERE f.conversation_id IN (SELECT s.conversation_id FROM ${FEEDBACK} s WHERE s.consent = 'shared') ${filter}`,
      conversationPublicId ? [uuidStringToBuffer(conversationPublicId)] : []
    );
    const byConversation = new Map();
    for (const row of choices) {
      const key = Number(row.conversation_id);
      if (!byConversation.has(key)) byConversation.set(key, []);
      byConversation.get(key).push(row);
    }
    const decided = [];
    for (const [conversationId, rows] of byConversation) {
      const latest = rows.reduce((a, b) => {
        const am = Number(a.updated_unix_ms);
        const bm = Number(b.updated_unix_ms);
        return bm > am || (bm === am && Number(b.id) > Number(a.id)) ? b : a;
      });
      if (latest.consent !== 'shared') continue;
      decided.push({
        conversationId,
        publicId: uuidBufferToString(latest.conversation_public_id),
        title: latest.title,
        startedUnixMs: Number(latest.conversation_created_unix_ms),
        sharedUnixMs: Number(latest.updated_unix_ms),
        consentTextVersion: latest.consent_text_version,
        rows
      });
    }
    decided.sort((a, b) => a.sharedUnixMs - b.sharedUnixMs || a.conversationId - b.conversationId);
    return decided;
  }

  // The ids of the conversations shared for evaluation, one page at a time, oldest decision first.
  async listSharedConversationIds({ sinceUnixMs = 0, after = null, limit = 500 } = {}) {
    const decided = (await this.sharedDecisions()).filter(d => d.sharedUnixMs >= sinceUnixMs);
    const remaining = after
      ? decided.filter(d => d.sharedUnixMs > after.sharedUnixMs
        || (d.sharedUnixMs === after.sharedUnixMs && d.conversationId > after.conversationId))
      : decided;
    const page = remaining.slice(0, limit);
    const last = page[page.length - 1];
    return {
      conversations: page.map(d => ({
        conversationId: d.publicId,
        title: d.title,
        sharedUnixMs: d.sharedUnixMs,
        consentTextVersion: d.consentTextVersion
      })),
      next: remaining.length > page.length ? { sharedUnixMs: last.sharedUnixMs, conversationId: last.conversationId } : null
    };
  }

  // One shared conversation in full: every question and answer in order. Each question carries every
  // model call made for it (purpose, model, tokens, time, cost) and every tool run it started: the
  // arguments, the preamble, every step with its message and data, the full result document, the
  // summary and, for a study, its workspace (request, plan, status and every artifact with what it was
  // made from). Each answer carries its model and the visitor's ratings. null when the conversation is
  // not shared (no consent, or declined or withdrawn as its latest choice).
  async getSharedConversation(conversationPublicId) {
    const [decision] = await this.sharedDecisions({ conversationPublicId });
    if (!decision) return null;
    const id = decision.conversationId;
    const [messageRows] = await this.db.execute(
      `SELECT id, public_id, parent_message_id, inference_call_id, role, content_text, created_unix_ms
         FROM ${MESSAGES} WHERE conversation_id = ? ORDER BY id`, [id]);
    const runs = await new RunRepository(this.db).listForConversation(id);
    const runIds = runs.map(r => Number(r.id));
    const workspaceIds = [...new Set(runs.filter(r => r.workspaceId !== null).map(r => Number(r.workspaceId)))];

    const callWhere = ['ic.conversation_id = ?'];
    const callParams = [id];
    if (runIds.length > 0) { callWhere.push(`ic.run_id IN (${marks(runIds)})`); callParams.push(...runIds); }
    if (workspaceIds.length > 0) { callWhere.push(`ic.workspace_id IN (${marks(workspaceIds)})`); callParams.push(...workspaceIds); }
    const [callRows] = await this.db.execute(
      `SELECT ic.id, ic.public_id, ic.run_id, ic.request_event_id, ic.workspace_id, ic.purpose, ic.agent_key, ic.status,
              ic.streamed, ic.message_count, ic.tool_count, ic.tool_call_count, ic.finish_reason, ic.input_tokens,
              ic.cached_input_tokens, ic.output_tokens, ic.reasoning_tokens, ic.total_tokens, ic.first_token_latency_ms,
              ic.total_latency_ms, ic.cost_microusd, ic.credential_source, ic.model_selection, ic.error_status,
              ic.error_code, ic.error_message, ic.started_unix_ms, ic.finished_unix_ms, im.config_key
         FROM ${INFERENCE_CALLS} ic JOIN ${INFERENCE_MODELS} im ON im.id = ic.inference_model_id
        WHERE ${callWhere.join(' OR ')}
        ORDER BY ic.id`, callParams);

    // Which question each model call belongs to: through its run, its study workspace, the answer it
    // wrote, or another call of the same request; anything left over is listed on the conversation.
    const turnByRun = new Map(runs.map(r => [Number(r.id), Number(r.requestMessageId)]));
    const turnByWorkspace = new Map(runs.filter(r => r.workspaceId !== null).map(r => [Number(r.workspaceId), Number(r.requestMessageId)]));
    const turnByAnswerCall = new Map(messageRows
      .filter(m => m.role === 'assistant' && m.inference_call_id !== null)
      .map(m => [Number(m.inference_call_id), Number(m.parent_message_id)]));
    const turnByCall = new Map();
    const turnByRequest = new Map();
    for (const call of callRows) {
      let turn;
      if (call.run_id !== null && turnByRun.has(Number(call.run_id))) turn = turnByRun.get(Number(call.run_id));
      else if (turnByAnswerCall.has(Number(call.id))) turn = turnByAnswerCall.get(Number(call.id));
      else if (call.workspace_id !== null && turnByWorkspace.has(Number(call.workspace_id))) turn = turnByWorkspace.get(Number(call.workspace_id));
      if (turn === undefined) continue;
      turnByCall.set(Number(call.id), turn);
      if (call.request_event_id !== null) turnByRequest.set(Number(call.request_event_id), turn);
    }
    for (const call of callRows) {
      if (turnByCall.has(Number(call.id)) || call.request_event_id === null) continue;
      const turn = turnByRequest.get(Number(call.request_event_id));
      if (turn !== undefined) turnByCall.set(Number(call.id), turn);
    }

    const workspaceById = new Map();
    if (workspaceIds.length > 0) {
      const [workspaceRows] = await this.db.execute(
        `SELECT id, public_id, workflow_key, status, request_text, plan_json, status_message, error_code, error_message,
                artifact_count, created_unix_ms, started_unix_ms, finished_unix_ms
           FROM ${WORKSPACES} WHERE id IN (${marks(workspaceIds)})`, workspaceIds);
      const [artifactRows] = await this.db.execute(
        `SELECT id, public_id, workspace_id, kind, type_key, format, name, producer_key, purpose, content_type,
                size_bytes, sha256, created_unix_ms
           FROM ${ARTIFACTS} WHERE workspace_id IN (${marks(workspaceIds)}) ORDER BY id`, workspaceIds);
      const [linkRows] = await this.db.execute(
        `SELECT artifact_id, related_artifact_id, relation, ordinal
           FROM ${ARTIFACT_LINKS} WHERE workspace_id IN (${marks(workspaceIds)}) ORDER BY artifact_id, ordinal`, workspaceIds);
      const artifactPublicId = new Map(artifactRows.map(a => [Number(a.id), uuidBufferToString(a.public_id)]));
      for (const w of workspaceRows) {
        workspaceById.set(Number(w.id), {
          workspaceId: uuidBufferToString(w.public_id),
          workflow: w.workflow_key,
          status: w.status,
          request: w.request_text,
          plan: parseJson(w.plan_json),
          statusMessage: w.status_message ?? null,
          error: w.error_code === null && w.error_message === null ? null : { code: w.error_code ?? null, message: w.error_message ?? null },
          artifactCount: count(w.artifact_count),
          createdUnixMs: Number(w.created_unix_ms),
          startedUnixMs: count(w.started_unix_ms),
          finishedUnixMs: count(w.finished_unix_ms),
          artifacts: artifactRows.filter(a => Number(a.workspace_id) === Number(w.id)).map(a => ({
            artifactId: uuidBufferToString(a.public_id),
            kind: a.kind,
            type: a.type_key,
            format: a.format,
            name: a.name,
            producer: a.producer_key,
            purpose: a.purpose ?? null,
            contentType: a.content_type ?? null,
            sizeBytes: count(a.size_bytes),
            sha256: a.sha256 ? Buffer.from(a.sha256).toString('hex') : null,
            createdUnixMs: Number(a.created_unix_ms),
            madeFrom: linkRows
              .filter(l => Number(l.artifact_id) === Number(a.id))
              .map(l => ({ artifactId: artifactPublicId.get(Number(l.related_artifact_id)) ?? null, relation: l.relation }))
          }))
        });
      }
    }

    const toExportRun = r => ({
      runId: r.publicId,
      tool: r.toolKey,
      toolCallId: r.toolCallId,
      model: r.modelConfigKey,
      arguments: r.arguments,
      preamble: r.preambleText,
      status: r.status,
      stepCount: r.stepCount,
      searchUrl: r.searchUrl,
      rowsFound: r.rowsFound,
      validationPassed: r.validationPassed,
      attempts: r.attempts,
      error: r.errorMessage,
      startedUnixMs: r.startedUnixMs,
      completedUnixMs: r.completedUnixMs,
      durationMs: r.completedUnixMs === null ? null : r.completedUnixMs - r.startedUnixMs,
      steps: r.events.map(e => ({
        sequence: e.sequenceNo,
        kind: e.eventKind,
        stage: e.stage,
        label: e.label,
        message: e.message,
        url: e.url,
        visual: e.visual,
        detail: e.detail,
        atUnixMs: e.createdUnixMs
      })),
      result: r.result,
      summary: r.summaryMd,
      workspace: r.workspaceId === null ? null : workspaceById.get(Number(r.workspaceId)) ?? null
    });

    const publicIdByMessage = new Map(messageRows.map(row => [Number(row.id), uuidBufferToString(row.public_id)]));
    const modelByCall = new Map(callRows.map(c => [Number(c.id), c.config_key]));
    const feedbackByAnswer = new Map(decision.rows.map(row => [Number(row.assistant_message_id), row]));
    const messages = messageRows.map((m) => {
      const message = { id: publicIdByMessage.get(Number(m.id)), role: m.role, text: m.content_text, createdUnixMs: Number(m.created_unix_ms) };
      if (m.role === 'user') {
        message.modelCalls = callRows.filter(c => turnByCall.get(Number(c.id)) === Number(m.id)).map(toModelCall);
        message.runs = runs.filter(r => Number(r.requestMessageId) === Number(m.id)).map(toExportRun);
      } else {
        const feedback = feedbackByAnswer.get(Number(m.id));
        message.inReplyTo = m.parent_message_id === null ? null : publicIdByMessage.get(Number(m.parent_message_id)) ?? null;
        message.model = m.inference_call_id === null ? null : modelByCall.get(Number(m.inference_call_id)) ?? null;
        message.feedback = feedback ? {
          consent: feedback.consent,
          correctness: feedback.correctness === null ? null : Number(feedback.correctness),
          completeness: feedback.completeness === null ? null : Number(feedback.completeness),
          usefulness: feedback.usefulness === null ? null : Number(feedback.usefulness),
          comment: feedback.comment_text ?? null,
          consentTextVersion: feedback.consent_text_version,
          updatedUnixMs: Number(feedback.updated_unix_ms)
        } : null;
      }
      return message;
    });
    return {
      conversationId: decision.publicId,
      title: decision.title,
      startedUnixMs: decision.startedUnixMs,
      sharedUnixMs: decision.sharedUnixMs,
      consentTextVersion: decision.consentTextVersion,
      messages,
      otherModelCalls: callRows.filter(c => !turnByCall.has(Number(c.id))).map(toModelCall)
    };
  }

  // The public id of a study workspace made by a run of a shared conversation, or null; the export
  // serves a workspace's files only through this check.
  async sharedWorkspace(conversationPublicId, workspacePublicId) {
    const workspace = uuidStringToBuffer(workspacePublicId);
    const [decision] = await this.sharedDecisions({ conversationPublicId });
    if (!decision) return null;
    const [rows] = await this.db.execute(
      `SELECT w.public_id
         FROM ${RUNS} r JOIN ${WORKSPACES} w ON w.id = r.workspace_id
        WHERE r.conversation_id = ? AND w.public_id = ?
        LIMIT 1`, [decision.conversationId, workspace]);
    return rows[0] ? uuidBufferToString(rows[0].public_id) : null;
  }
}

module.exports = {
  CONSENT_TEXT_VERSION,
  EvaluationFeedbackRepository,
  FeedbackInputError,
  MAX_COMMENT_CHARS,
  RATINGS,
  feedbackInput
};
