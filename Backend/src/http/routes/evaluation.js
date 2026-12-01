'use strict';

const express = require('express');
const { FeedbackInputError, feedbackInput } = require('../../database/repositories/evaluationFeedback');

function invalidUuid(error) {
  return error instanceof TypeError && error.message === 'Invalid UUID.';
}

// The optional evaluation prompt under an answer: whether the visitor shared this question and
// answer for evaluation, and their ratings. Mounted behind authentication and CSRF like
// /conversations; a visitor reaches only answers in their own conversations.
function createRouter({ evaluationFeedback }) {
  const router = express.Router();

  router.get('/feedback', async (req, res, next) => {
    try {
      const messageId = String(req.query?.messageId || '').trim();
      if (!messageId) return res.status(400).json({ error: 'message_id_required' });
      const answer = await evaluationFeedback.ownedAnswer(messageId, req.auth.visitorId);
      if (!answer) return res.status(404).json({ error: 'answer_not_found' });
      return res.json({ feedback: await evaluationFeedback.get(messageId, req.auth.visitorId) });
    } catch (error) {
      if (invalidUuid(error)) return res.status(400).json({ error: 'invalid_message_id' });
      return next(error);
    }
  });

  router.put('/feedback', async (req, res, next) => {
    try {
      const messageId = String(req.body?.messageId || '').trim();
      if (!messageId) return res.status(400).json({ error: 'message_id_required' });
      const input = feedbackInput(req.body);
      const feedback = await evaluationFeedback.save(messageId, req.auth.visitorId, input);
      if (!feedback) return res.status(404).json({ error: 'answer_not_found' });
      return res.json({ feedback });
    } catch (error) {
      if (error instanceof FeedbackInputError) return res.status(400).json({ error: error.code });
      if (invalidUuid(error)) return res.status(400).json({ error: 'invalid_message_id' });
      return next(error);
    }
  });

  return router;
}

module.exports = { createRouter };
