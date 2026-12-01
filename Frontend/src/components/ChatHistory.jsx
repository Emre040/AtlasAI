import React, {useState} from 'react';
import './ChatHistory.css';
import {getUiConfig} from '../api/config';
import {formatRelativeTime} from "../utils/textUtils";
import {buildConversationTitle} from "../utils/conversationUtils";

const UI_CONFIG = getUiConfig();

// The conversation list. With onDeleteConversation each conversation gets a delete button; it
// asks first on the page itself ("Delete this conversation?"), because deleting erases the
// questions and answers on the server for good.
export function ChatHistory({ conversations, selectedConversation, onSelectConversation, onNewChat, onDeleteConversation }) {
  const [confirming, setConfirming] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const [failed, setFailed] = useState(null);

  const confirmDelete = async id => {
    setDeleting(id);
    setFailed(null);
    try {
      await onDeleteConversation(id);
      setConfirming(null);
    } catch {
      setFailed(id);
    } finally {
      setDeleting(null);
    }
  };

  return (
    <>
      <div className="HPAG-sidebar-logo">
        <img src="https://www.proteinatlas.org/images_static/logo.svg" alt="Human Protein Atlas" />
      </div>
      <div className="HPAG-sidebar-header">
        <h2>Conversations</h2>
        <button className="HPAG-new-chat-btn" onClick={onNewChat}>
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" xmlns="http://www.w3.org/2000/svg">
            <path d="M7 1V13M1 7H13" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/>
          </svg>
          New
        </button>
      </div>

      <div className="HPAG-conversations-list">
        {conversations.map(conv => (
          <div key={conv.id} className="HPAG-conversation-row">
            <button type="button"
                    className={`HPAG-conversation-item ${selectedConversation === conv.id ? 'HPAG-active' : ''}`}
                    aria-current={selectedConversation === conv.id ? 'page' : undefined}
                    onClick={() => onSelectConversation(conv.id)}
            >
              <div className="HPAG-conversation-title">{buildConversationTitle(conv, UI_CONFIG.maxConversationTitleLength)}</div>
              <div className="HPAG-conversation-date">{formatRelativeTime(conv.created_at || conv.date)}</div>
            </button>
            {onDeleteConversation && confirming !== conv.id && (
              <button type="button"
                      className="HPAG-conversation-delete"
                      aria-label="Delete conversation"
                      title="Delete conversation"
                      onClick={() => { setConfirming(conv.id); setFailed(null); }}
              >
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                  <path d="M2 3h8M4.5 3V2h3v1M3 3l.5 7h5L9 3" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
              </button>
            )}
            {onDeleteConversation && confirming === conv.id && (
              <div className="HPAG-conversation-confirm" role="group" aria-label="Confirm delete">
                <span>{failed === conv.id ? 'That did not work. Try again?' : 'Delete this conversation for good?'}</span>
                <button type="button" className="HPAG-confirm-delete" disabled={deleting === conv.id} onClick={() => confirmDelete(conv.id)}>
                  {deleting === conv.id ? 'Deleting…' : 'Delete'}
                </button>
                <button type="button" className="HPAG-confirm-cancel" disabled={deleting === conv.id} onClick={() => { setConfirming(null); setFailed(null); }}>
                  Cancel
                </button>
              </div>
            )}
          </div>
        ))}
      </div>
    </>
  );
}
