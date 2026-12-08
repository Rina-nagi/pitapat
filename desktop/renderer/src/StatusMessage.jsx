import React from 'react';
import './status-message.css';

function renderStatus(kind, { as: Tag = 'p', id, children }) {
  return <Tag id={id} className={`ui-status-message ui-state-${kind}`} role={kind === 'error' ? 'alert' : 'status'}>{children}</Tag>;
}

export function LoadingState(props) { return renderStatus('loading', props); }
export function EmptyState(props) { return renderStatus('empty', props); }
export function ErrorState(props) { return renderStatus('error', props); }
