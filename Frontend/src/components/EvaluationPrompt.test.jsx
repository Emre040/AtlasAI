import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { vi } from 'vitest';
import EvaluationPrompt from './EvaluationPrompt';
import { authenticatedFetch } from '../api/auth';

vi.mock('../api/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.mock('../api/config', () => ({ getApiEndpoint: key => `http://api.test/${key}` }));

const ANSWER = '01a22f92-d3dc-790c-91cd-4ef098e84966';

function respond(body, ok = true) {
  return { ok, json: async () => body };
}

beforeEach(() => {
  vi.clearAllMocks();
});

test('nothing is shown for an older answer until its thumbs are pressed', async () => {
  authenticatedFetch.mockResolvedValue(respond({ feedback: null }));
  const { rerender } = render(<EvaluationPrompt messageId={ANSWER} invite={false} openSignal={0} />);
  await waitFor(() => expect(authenticatedFetch).toHaveBeenCalled());
  expect(screen.queryByText(/Help/)).not.toBeInTheDocument();
  rerender(<EvaluationPrompt messageId={ANSWER} invite={false} openSignal={1} />);
  expect(await screen.findByText('Help evaluate AtlasAI')).toBeInTheDocument();
});

test('the latest answer invites; sharing sends the consent with the ratings and shows Edit and Withdraw', async () => {
  authenticatedFetch
    .mockResolvedValueOnce(respond({ feedback: null }))
    .mockResolvedValueOnce(respond({ feedback: { consent: 'shared', ratings: { correctness: 4, completeness: null, usefulness: null } } }));
  render(<EvaluationPrompt messageId={ANSWER} invite openSignal={0} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Share and rate' }));
  fireEvent.click(screen.getAllByRole('radio', { name: '4' })[0]);
  fireEvent.click(screen.getByRole('button', { name: 'Share for evaluation' }));
  expect(await screen.findByText('Shared for evaluation')).toBeInTheDocument();
  const [, put] = authenticatedFetch.mock.calls;
  expect(put[0]).toBe('http://api.test/evaluationFeedback');
  expect(put[1].method).toBe('PUT');
  expect(JSON.parse(put[1].body)).toMatchObject({ messageId: ANSWER, consent: 'shared', ratings: { correctness: 4 } });
  expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Withdraw' })).toBeInTheDocument();
});

test('No thanks records a decline and nothing else', async () => {
  authenticatedFetch
    .mockResolvedValueOnce(respond({ feedback: null }))
    .mockResolvedValueOnce(respond({ feedback: { consent: 'declined' } }));
  render(<EvaluationPrompt messageId={ANSWER} invite openSignal={0} />);
  fireEvent.click(await screen.findByRole('button', { name: 'No thanks' }));
  expect(await screen.findByRole('button', { name: 'Rate this answer' })).toBeInTheDocument();
  const [, put] = authenticatedFetch.mock.calls;
  expect(JSON.parse(put[1].body)).toEqual({ messageId: ANSWER, consent: 'declined' });
});
