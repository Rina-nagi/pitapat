import React from 'react';
import Button from '../Button.jsx';
import { EmptyState, LoadingState } from '../StatusMessage.jsx';
import { stepText } from './board-data.js';
import PageMore from './PageMore.jsx';
import BoardReadProblem from './BoardReadProblem.jsx';
import { usePolledPages } from './threadPages.js';

const BUILDING_PAGE = ['/api/threads?status=building&limit=50'];

export default function BoardActiveLines({ api, total, projects, enabled = true, onOpenThread }) {
  const pages = usePolledPages(api, BUILDING_PAGE, { enabled });
  if (!pages.loaded) return pages.error ? <BoardReadProblem error={pages.error} /> : <LoadingState>正在读取施工中的线…</LoadingState>;
  const archived = new Set(projects.filter(project => project.archived).map(project => project.id));
  const threads = pages.rows.filter(thread => !thread.archived && !archived.has(thread.project));
  return <section className="board-summary-list">
    <h2>施工中的线 · {total ?? threads.length}</h2>
    {!threads.length && pages.nextCursor == null && <EmptyState>现在没有施工中的线</EmptyState>}
    {threads.map(thread => <Button variant="ghost" type="button" className="board-summary-row" key={thread.name} onClick={() => onOpenThread(thread.name)}>
      <strong>{thread.name}</strong>
      <span>{projects.find(project => project.id === thread.project)?.name || thread.project || '未分组'}</span>
      <span>{thread.holder || '—'}</span>
      <span>{stepText(thread.progress)}</span>
    </Button>)}
    <PageMore pages={pages} />
  </section>;
}
