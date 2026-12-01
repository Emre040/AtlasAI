'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { log } = require('../../logging/logger');

// The research team's read of the conversations visitors shared for the AtlasAI evaluation:
//
//   GET /evaluation/export/conversations?since=2026-12-01&limit=500&cursor=<nextCursor>
//       the ids of the shared conversations, oldest decision first
//   GET /evaluation/export/conversations/<conversationId>
//       one shared conversation in full
//   Authorization: Bearer <the 64-character secret in ATLAS_EVALUATION_EXPORT_SECRET_FILE>
//
// A conversation is readable only while its latest evaluation choice is 'shared'; any other id
// answers 404, so nothing else leaves through it. Without the secret file the endpoints do not exist
// (404); a missing or wrong token gets 401 and is logged.

const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 1000;

function secretMatches(provided, expected) {
  if (typeof provided !== 'string' || provided === '') return false;
  const providedHash = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const expectedHash = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(providedHash, expectedHash);
}

function bearerToken(req) {
  const match = String(req.get('authorization') || '').match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

function encodeCursor(next) {
  return Buffer.from(JSON.stringify([next.sharedUnixMs, next.conversationId]), 'utf8').toString('base64url');
}

function decodeCursor(value) {
  try {
    const [sharedUnixMs, conversationId] = JSON.parse(Buffer.from(String(value), 'base64url').toString('utf8'));
    if (Number.isSafeInteger(sharedUnixMs) && Number.isSafeInteger(conversationId)) return { sharedUnixMs, conversationId };
  } catch {
    // falls through to null
  }
  return null;
}

// since: Unix milliseconds or a date such as 2026-12-01; absent means from the start.
function parseSince(value) {
  if (value === undefined || value === '') return 0;
  const text = String(value);
  const ms = /^\d+$/.test(text) ? Number(text) : Date.parse(text);
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : null;
}

function parseLimit(value) {
  if (value === undefined || value === '') return DEFAULT_LIMIT;
  const limit = Number(value);
  return Number.isInteger(limit) && limit >= 1 && limit <= MAX_LIMIT ? limit : null;
}

function createRouter({ evaluationFeedback, secret }) {
  const router = express.Router();

  router.use((req, res, next) => {
    if (!secret) return res.status(404).json({ error: 'not_found' });
    if (!secretMatches(bearerToken(req), secret)) {
      (req.log || log).warn('EVALUATION_EXPORT_DENIED', 'Evaluation export refused: missing or wrong token');
      return res.status(401).json({ error: 'unauthorized' });
    }
    return next();
  });

  router.get('/conversations', async (req, res, next) => {
    try {
      const sinceUnixMs = parseSince(req.query?.since);
      if (sinceUnixMs === null) return res.status(400).json({ error: 'invalid_since' });
      const limit = parseLimit(req.query?.limit);
      if (limit === null) return res.status(400).json({ error: 'invalid_limit' });
      const after = req.query?.cursor ? decodeCursor(req.query.cursor) : null;
      if (req.query?.cursor && !after) return res.status(400).json({ error: 'invalid_cursor' });

      const page = await evaluationFeedback.listSharedConversationIds({ sinceUnixMs, after, limit });
      (req.log || log).info('EVALUATION_EXPORT_LISTED', 'Shared conversation ids listed', {
        conversations: page.conversations.length,
        sinceUnixMs,
        more: Boolean(page.next)
      });
      res.set('Cache-Control', 'no-store');
      return res.json({ conversations: page.conversations, nextCursor: page.next ? encodeCursor(page.next) : null });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/conversations/:conversationId', async (req, res, next) => {
    try {
      const conversation = await evaluationFeedback.getSharedConversation(String(req.params.conversationId));
      if (!conversation) return res.status(404).json({ error: 'not_shared' });
      (req.log || log).info('EVALUATION_EXPORT_SERVED', 'A shared conversation was exported', {
        conversationId: conversation.conversationId,
        messages: conversation.messages.length
      });
      res.set('Cache-Control', 'no-store');
      return res.json({ conversation });
    } catch (error) {
      if (error instanceof TypeError && error.message === 'Invalid UUID.') {
        return res.status(400).json({ error: 'invalid_conversation_id' });
      }
      return next(error);
    }
  });

  return router;
}

module.exports = { createRouter, decodeCursor, encodeCursor, secretMatches };
