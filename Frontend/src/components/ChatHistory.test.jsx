import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { vi } from 'vitest';
import { ChatHistory } from './ChatHistory';

const conversations = [
  { id: '01a22f92-d3dc-790c-91cd-4ef098e84966', title: 'Where is TP53 expressed?', created_at: Date.now() },
  { id: '01a22f92-d3dc-790c-91cd-4ef098e84967', title: 'ALB in liver', created_at: Date.now() }
];

function renderHistory(onDeleteConversation) {
  return render(
    <ChatHistory
      conversations={conversations}
      selectedConversation={conversations[0].id}
      onSelectConversation={() => {}}
      onNewChat={() => {}}
      onDeleteConversation={onDeleteConversation}
    />
  );
}

test('without a delete handler the list has no delete buttons', () => {
  renderHistory(undefined);
  expect(screen.queryByRole('button', { name: 'Delete conversation' })).not.toBeInTheDocument();
});

test('delete asks first on the page and deletes only after Delete is pressed', async () => {
  const onDelete = vi.fn().mockResolvedValue(undefined);
  renderHistory(onDelete);
  fireEvent.click(screen.getAllByRole('button', { name: 'Delete conversation' })[1]);
  expect(screen.getByText('Delete this conversation for good?')).toBeInTheDocument();
  expect(onDelete).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByText('Delete this conversation for good?')).not.toBeInTheDocument();

  fireEvent.click(screen.getAllByRole('button', { name: 'Delete conversation' })[1]);
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(onDelete).toHaveBeenCalledWith(conversations[1].id));
  await waitFor(() => expect(screen.queryByText('Delete this conversation for good?')).not.toBeInTheDocument());
});

test('a failed delete keeps the question open and says so', async () => {
  const onDelete = vi.fn().mockRejectedValue(new Error('Delete failed (500).'));
  renderHistory(onDelete);
  fireEvent.click(screen.getAllByRole('button', { name: 'Delete conversation' })[0]);
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  expect(await screen.findByText('That did not work. Try again?')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled();
});
