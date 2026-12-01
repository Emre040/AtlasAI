'use strict';

const {
  createUuidV7,
  uuidBufferToString,
  uuidStringToBuffer
} = require('../../shared/ids');

// A visitor's consent to share one question and AtlasAI's answer for evaluation, with the
// visitor's own ratings (schema.sql `evaluation_feedback`). Only the owner of the conversation
// can read or change the row of one of its answers.

const FEEDBACK = '`atlasai`.`evaluation_feedback`';
const MESSAGES = '`atlasai`.`messages`';
const CONVERSATIONS = '`atlasai`.`conversations`';

const CONSENTS = new Set(['shared', 'declined', 'withdrawn']);
const RATINGS = ['correctness', 'completeness', 'usefulness'];
const MAX_COMMENT_CHARS = 2000;
// The wording of the consent the page shows; a new wording gets a new version, so every row
// says which text its visitor agreed to.
const CONSENT_TEXT_VERSION = '2026-12-01';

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

  // Every pair shared for evaluation, oldest first: the question as asked, the answer as given,
  // and the visitor's ratings. Declined and withdrawn rows never leave the database.
  async listShared({ sinceUnixMs = 0 } = {}) {
    const [rows] = await this.db.execute(
      `SELECT f.public_id, f.consent_text_version, f.correctness, f.completeness, f.usefulness,
              f.comment_text, f.created_unix_ms, f.updated_unix_ms,
              a.public_id AS answer_public_id, a.content_text AS answer_text, a.created_unix_ms AS answered_unix_ms,
              q.public_id AS question_public_id, q.content_text AS question_text,
              c.public_id AS conversation_public_id
         FROM ${FEEDBACK} f
         JOIN ${MESSAGES} a ON a.id = f.assistant_message_id
         JOIN ${MESSAGES} q ON q.id = a.parent_message_id
         JOIN ${CONVERSATIONS} c ON c.id = f.conversation_id
        WHERE f.consent = 'shared' AND f.updated_unix_ms >= ?
        ORDER BY f.updated_unix_ms, f.id`,
      [sinceUnixMs]
    );
    return rows.map((row) => ({
      feedbackId: uuidBufferToString(row.public_id),
      conversationId: uuidBufferToString(row.conversation_public_id),
      questionId: uuidBufferToString(row.question_public_id),
      answerId: uuidBufferToString(row.answer_public_id),
      question: row.question_text,
      answer: row.answer_text,
      answeredUnixMs: Number(row.answered_unix_ms),
      consentTextVersion: row.consent_text_version,
      correctness: row.correctness === null ? null : Number(row.correctness),
      completeness: row.completeness === null ? null : Number(row.completeness),
      usefulness: row.usefulness === null ? null : Number(row.usefulness),
      comment: row.comment_text ?? null,
      sharedUnixMs: Number(row.created_unix_ms),
      updatedUnixMs: Number(row.updated_unix_ms)
    }));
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
