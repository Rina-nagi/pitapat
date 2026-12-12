import React from 'react';
import Button from '../Button.jsx';
import { LoadingState } from '../StatusMessage.jsx';
import { stepText } from './board-data.js';
import { threadStatusClass, threadStatusText } from './thread-words.js';
import { orderStatusText } from '../orderStatus.js';
import PageMore from './PageMore.jsx';
import BoardReadProblem from './BoardReadProblem.jsx';
import { usePolledPages } from './threadPages.js';

const newestFirst = (a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')) || String(b.name).localeCompare(String(a.name));

function UngroupedThreads({ api, items, onOpenThread }) {
  const pages = usePolledPages(api, ['/api/threads?unassigned=1&limit=50', ...items.strayProjects.map(project => `/api/threads?project=${encodeURIComponent(project)}&limit=50`)]);
  if (!pages.loaded) return pages.error ? <BoardReadProblem error={pages.error} /> : <LoadingState>正在读取未分组…</LoadingState>;
  const threads = [...pages.rows].sort(newestFirst);
  return <>
    <div className="line-list">
      {threads.map(thread => <Button variant="ghost" key={thread.name} className="line-row" onClick={() => onOpenThread(thread.name)}>
        <span className="line-row-name"><strong>{thread.name}</strong></span>
        <span>{thread.holder || '—'}</span>
        <span>{stepText(thread.progress)}</span>
        <span />
        <span className={`status-text ${threadStatusClass(thread.status)}`}>{threadStatusText(thread.status)}</span>
      </Button>)}
    </div>
    <PageMore pages={pages} />
  </>;
}

export default function BoardUngrouped({ api, items, onOpenThread }) {
  return <section className="board-ungrouped">
    <h2>未分组</h2>
    <h3>没挂项目的线 · {items.lineCount}</h3>
    <UngroupedThreads key={items.lineCount} api={api} items={items} onOpenThread={onOpenThread} />
    <h3>没挂项目的单 · {items.orders.length}</h3>
    <div className="line-list">
      {items.orders.map(order => <div key={order.id} className="ungrouped-order">
        <strong>{order.id}</strong><span>{order.title}</span><span>{order.assignee || '还没派'}</span><span>{orderStatusText(order.status)}</span>
      </div>)}
    </div>
  </section>;
}
