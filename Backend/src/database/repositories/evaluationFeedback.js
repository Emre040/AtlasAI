'use strict';

const {
  createUuidV7,
  uuidBufferToString,
  uuidStringToBuffer
} = require('../../shared/ids');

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

  // One shared conversation in full: every question and answer, each question with the tool runs it
  // started (tool, status, model, rows found, error, duration), each answer with its model and the
  // visitor's ratings. null when the conversation is not shared (no consent, or declined or
  // withdrawn as its latest choice), so nothing else can be read through it.
  async getSharedConversation(conversationPublicId) {
    const [decision] = await this.sharedDecisions({ conversationPublicId });
    if (!decision) return null;
    const id = decision.conversationId;
    const [messageRows] = await this.db.execute(
      `SELECT id, public_id, parent_message_id, inference_call_id, role, content_text, created_unix_ms
         FROM ${MESSAGES} WHERE conversation_id = ? ORDER BY id`, [id]);
    const [runRows] = await this.db.execute(
      `SELECT r.request_message_id, r.tool_key, r.status, r.rows_found, r.error_message,
              r.started_unix_ms, r.completed_unix_ms, im.config_key
         FROM ${RUNS} r JOIN ${INFERENCE_MODELS} im ON im.id = r.inference_model_id
        WHERE r.conversation_id = ? ORDER BY r.id`, [id]);
    const callIds = [...new Set(messageRows.filter(m => m.inference_call_id !== null).map(m => Number(m.inference_call_id)))];
    const modelByCall = new Map();
    if (callIds.length > 0) {
      const [callRows] = await this.db.execute(
        `SELECT ic.id, im.config_key FROM ${INFERENCE_CALLS} ic JOIN ${INFERENCE_MODELS} im ON im.id = ic.inference_model_id
          WHERE ic.id IN (${callIds.map(() => '?').join(', ')})`, callIds);
      for (const row of callRows) modelByCall.set(Number(row.id), row.config_key);
    }
    const publicIdByMessage = new Map(messageRows.map(row => [Number(row.id), uuidBufferToString(row.public_id)]));
    const feedbackByAnswer = new Map(decision.rows.map(row => [Number(row.assistant_message_id), row]));
    const messages = messageRows.map((m) => {
      const message = { id: publicIdByMessage.get(Number(m.id)), role: m.role, text: m.content_text, createdUnixMs: Number(m.created_unix_ms) };
      if (m.role === 'user') {
        message.runs = runRows
          .filter(r => Number(r.request_message_id) === Number(m.id))
          .map(r => ({
            tool: r.tool_key,
            status: r.status,
            model: r.config_key,
            rowsFound: r.rows_found === null ? null : Number(r.rows_found),
            error: r.error_message ?? null,
            durationMs: r.completed_unix_ms === null ? null : Number(r.completed_unix_ms) - Number(r.started_unix_ms)
          }));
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
      messages
    };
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
