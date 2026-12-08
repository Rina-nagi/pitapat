import React from 'react';
import { EmptyState, LoadingState } from '../StatusMessage.jsx';
import PageMore from './PageMore.jsx';
import BoardReadProblem from './BoardReadProblem.jsx';
import mapLineRow from './MapLineRow.jsx';
import { usePolledPages } from './threadPages.js';

const tabPath = (project, view) => `/api/threads?project=${encodeURIComponent(project)}&kind=main&${view === 'other' ? 'mapped=0' : `status=${view}&mapped=1`}&limit=50`;

export default function MapThreadTab({ api, project, view, onOpenThread }) {
  const pages = usePolledPages(api, [tabPath(project, view)]);
  if (!pages.loaded) return pages.error ? <BoardReadProblem error={pages.error} /> : <LoadingState>正在读取…</LoadingState>;
  return <>
    {pages.rows.length ? <div className="line-list">{pages.rows.map(thread => mapLineRow({ thread, onOpen: onOpenThread }))}</div>
      : pages.nextCursor == null && <EmptyState>还没有线</EmptyState>}
    <PageMore pages={pages} />
  </>;
}
