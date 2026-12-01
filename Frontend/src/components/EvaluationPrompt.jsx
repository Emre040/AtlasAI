import React, { useEffect, useState } from 'react';
import { authenticatedFetch } from '../api/auth';
import { getApiEndpoint } from '../api/config';
import './EvaluationPrompt.css';

// The optional evaluation prompt under an answer (Nature Methods revision, 30 Nov 2026): a
// visitor may share this conversation (their questions and AtlasAI's answers) with the research
// team and rate the
// answer's correctness, completeness and usefulness. Nothing is shared unless they choose to,
// and a shared pair can be withdrawn. The backend keeps one choice per answer (/evaluation).

const SCALES = [
  { key: 'correctness', label: 'Correct', hint: 'Are the facts and numbers right?' },
  { key: 'completeness', label: 'Complete', hint: 'Does it answer the whole question?' },
  { key: 'usefulness', label: 'Useful', hint: 'Does it help your research?' },
];

const EMPTY = { correctness: null, completeness: null, usefulness: null };

async function readFeedback(messageId) {
  const response = await authenticatedFetch(`${getApiEndpoint('evaluationFeedback')}?messageId=${encodeURIComponent(messageId)}`);
  if (!response.ok) return null;
  return (await response.json()).feedback || null;
}

async function saveFeedback(body) {
  const response = await authenticatedFetch(getApiEndpoint('evaluationFeedback'), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'save_failed');
  return (await response.json()).feedback;
}

function Scale({ scale, value, onChange, disabled }) {
  return (
    <div className="HPAG-eval-scale" role="radiogroup" aria-label={scale.label}>
      <div className="HPAG-eval-scale-head">
        <span className="HPAG-eval-scale-label">{scale.label}</span>
        <span className="HPAG-eval-scale-hint">{scale.hint}</span>
      </div>
      <div className="HPAG-eval-scale-steps">
        {[1, 2, 3, 4, 5].map((step) => (
          <button
            key={step}
            type="button"
            role="radio"
            aria-checked={value === step}
            className={`HPAG-eval-step${value === step ? ' is-on' : ''}${value !== null && step <= value ? ' is-filled' : ''}`}
            onClick={() => onChange(value === step ? null : step)}
            disabled={disabled}
            title={step === 1 ? 'Not at all' : step === 5 ? 'Fully' : String(step)}
          >
            {step}
          </button>
        ))}
      </div>
    </div>
  );
}

// state: 'loading' | 'invite' | 'form' | 'shared' | 'declined' | 'hidden'
function EvaluationPrompt({ messageId, invite = false, openSignal = 0 }) {
  const [state, setState] = useState('loading');
  const [ratings, setRatings] = useState(EMPTY);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    readFeedback(messageId)
      .then((feedback) => {
        if (!active) return;
        if (feedback?.consent === 'shared') {
          setRatings(feedback.ratings || EMPTY);
          setComment(feedback.comment || '');
          setState('shared');
        } else if (feedback?.consent === 'declined' || feedback?.consent === 'withdrawn') {
          setState('declined');
        } else {
          setState(invite ? 'invite' : 'hidden');
        }
      })
      .catch(() => { if (active) setState(invite ? 'invite' : 'hidden'); });
    return () => { active = false; };
  }, [messageId, invite]);

  // The answer's thumbs open the form.
  useEffect(() => {
    if (openSignal > 0) setState((current) => (current === 'shared' ? 'shared' : 'form'));
  }, [openSignal]);

  const submit = async (consent) => {
    setBusy(true);
    setError('');
    try {
      const feedback = await saveFeedback({
        messageId,
        consent,
        ...(consent === 'shared' ? { ratings, comment } : {}),
      });
      if (feedback?.consent === 'shared') setState('shared');
      else {
        setRatings(EMPTY);
        setComment('');
        setState('declined');
      }
    } catch (err) {
      setError('That did not save. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  if (state === 'loading' || state === 'hidden') return null;

  if (state === 'declined') {
    return (
      <button type="button" className="HPAG-eval-reopen" onClick={() => setState('form')}>
        Rate this answer
      </button>
    );
  }

  if (state === 'invite') {
    return (
      <div className="HPAG-eval HPAG-eval-invite">
        <span className="HPAG-eval-invite-text">
          Help us evaluate AtlasAI: share this conversation with the research team?
        </span>
        <div className="HPAG-eval-invite-actions">
          <button type="button" className="HPAG-eval-btn HPAG-eval-btn-primary" onClick={() => setState('form')}>
            Share and rate
          </button>
          <button type="button" className="HPAG-eval-btn" onClick={() => submit('declined')} disabled={busy}>
            No thanks
          </button>
        </div>
      </div>
    );
  }

  if (state === 'shared') {
    return (
      <div className="HPAG-eval HPAG-eval-done">
        <span className="HPAG-eval-done-mark" aria-hidden="true">✓</span>
        <span className="HPAG-eval-done-text">
          Shared for evaluation
          {SCALES.some((scale) => ratings[scale.key]) && (
            <span className="HPAG-eval-done-ratings">
              {SCALES.filter((scale) => ratings[scale.key]).map((scale) => `${scale.label} ${ratings[scale.key]}/5`).join(' · ')}
            </span>
          )}
        </span>
        <button type="button" className="HPAG-eval-link" onClick={() => setState('form')} disabled={busy}>Edit</button>
        <button type="button" className="HPAG-eval-link" onClick={() => submit('withdrawn')} disabled={busy}>Withdraw</button>
      </div>
    );
  }

  return (
    <div className="HPAG-eval HPAG-eval-form">
      <div className="HPAG-eval-title">Help evaluate AtlasAI</div>
      <p className="HPAG-eval-consent">
        Share this conversation, your questions and AtlasAI&apos;s answers, with the AtlasAI research team, who review
        shared conversations, including the ones that went wrong, to measure how well AtlasAI answers real research
        questions. Nothing is shared unless you choose to, and you can withdraw it here at any time. Ratings are
        optional.
      </p>
      <div className="HPAG-eval-scales">
        {SCALES.map((scale) => (
          <Scale
            key={scale.key}
            scale={scale}
            value={ratings[scale.key]}
            disabled={busy}
            onChange={(value) => setRatings((current) => ({ ...current, [scale.key]: value }))}
          />
        ))}
      </div>
      <textarea
        className="HPAG-eval-comment"
        value={comment}
        maxLength={2000}
        onChange={(event) => setComment(event.target.value)}
        placeholder="Anything wrong or missing? (optional)"
        rows={2}
        disabled={busy}
      />
      {error && <div className="HPAG-eval-error">{error}</div>}
      <div className="HPAG-eval-form-actions">
        <button type="button" className="HPAG-eval-btn HPAG-eval-btn-primary" onClick={() => submit('shared')} disabled={busy}>
          {busy ? 'Saving…' : 'Share for evaluation'}
        </button>
        <button type="button" className="HPAG-eval-btn" onClick={() => submit('declined')} disabled={busy}>
          Don&apos;t share
        </button>
      </div>
    </div>
  );
}

export default EvaluationPrompt;
