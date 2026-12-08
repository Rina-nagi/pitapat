import React from 'react';
import Button from '../Button.jsx';
import { EmptyState, ErrorState } from '../StatusMessage.jsx';
import { workspaceName } from './board-main-agent.js';
import { askedAgo } from './asked-ago.js';

export default function BoardQueuedWindows({ queued, workspaces, onOpenThread }) {
  return <section className="board-summary-list">
    <h2>排队中的窗</h2>
    {!Array.isArray(queued) ? <ErrorState>排队状态读不到</ErrorState>
      : !queued.length ? <EmptyState>现在没有排队的窗</EmptyState>
        : queued.map(item => {
          const Row = item.thread ? Button : 'div';
          return <Row className="board-summary-row" key={JSON.stringify([item.parent, item.workspace, item.thread])} {...(item.thread ? { variant: 'ghost', type: 'button', onClick: () => onOpenThread(item.thread) } : {})}>
            <strong>{workspaceName(workspaces, item.workspace)}</strong>
            <span>{item.thread || '—'}</span>
            <span>排着 {item.count} 条</span>
            <span>已等 {askedAgo(item.since)}</span>
          </Row>;
        })}
  </section>;
}
