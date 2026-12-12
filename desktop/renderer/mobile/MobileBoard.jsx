import React from 'react';
import Button from '../src/Button.jsx';
import SegmentedControl from '../src/SegmentedControl.jsx';
import { EmptyState, ErrorState, LoadingState } from '../src/StatusMessage.jsx';
import { pendingOverview, percent, stepText } from '../src/board/board-data.js';
import { threadDiscussing, threadStatusClass, threadStatusText } from '../src/board/thread-words.js';
import BoardMap from '../src/board/BoardMap.jsx';
import PageMore from '../src/board/PageMore.jsx';
import { threadKey, threadPage, usePageTail } from '../src/board/threadPages.js';
import InspectorOrders from '../src/InspectorOrders.jsx';
import MobileBoardThread from './MobileBoardThread.jsx';
import MobileBoardProjects from './MobileBoardProjects.jsx';
import MobileReviewOrders from './MobileReviewOrders.jsx';
import MobilePendingCard from './MobilePendingCard.jsx';
import useMobileBoardRead from './useMobileBoardRead.js';
import useKeptScroll from './useKeptScroll.js';
import { askWindowIds } from '../src/board/ask-names.js';
import { useKnownSides } from '../src/sideDirectory.js';
import '../src/board/project-management.css';

const LINES_PAGE = '/api/threads?kind=main&status=building,discussing&limit=50';

function BoardMapLayer({ api, top, kept, under, onOpenThread }) {
  const { scroller, onScroll } = useKeptScroll(kept.tops, top, under);
  const memory = kept.maps.get(top) ?? kept.maps.set(top, {}).get(top);
  return <section ref={scroller} className="mobile-board mobile-board-map mobile-page" aria-label="功能地图" onScroll={onScroll}>
    <BoardMap key={top.project} project={{ id: top.project, name: top.name }} api={api} focus={top.item} kept={memory} onOpenThread={onOpenThread} />
  </section>;
}

function linesTabText(read, lines) {
  if (read.state !== 'ok') return '—';
  return lines.nextCursor == null ? lines.rows.length : `${lines.rows.length}+`;
}

export default function MobileBoard({ api, crew, connected, active, kept, top, tab, onTab, revision, undelivered, onOpenThread, onOpenMap, onOpenWindow, onShowWorkspace, onReply, submit, onSent, onConflict, onOpenOrder }) {
  const asks = useMobileBoardRead({ api, path: '/api/asks', kind: 'asks', active: active && !top, revision, poll: true });
  const threads = useMobileBoardRead({ api, path: LINES_PAGE, kind: 'page', active: active && !top, revision, poll: true });
  const counts = useMobileBoardRead({ api, path: '/api/threads?counts=project', kind: 'counts', active: active && !top, revision, poll: true });
  const projects = useMobileBoardRead({ api, path: '/api/projects', kind: 'list', active, revision: 0, poll: true });
  const recipients = useMobileBoardRead({ api, path: '/api/asks/recipients', kind: 'recipients', active, revision: 0, poll: false });
  const projectNames = projects.state === 'ok' ? projects.data : [];
  const names = recipients.data;
  const pending = pendingOverview(asks.data, projectNames);
  useKnownSides(crew.sideDirectory, askWindowIds(asks.data || [], undelivered), []);
  const lines = usePageTail(api, [LINES_PAGE], threads.data ? [{ path: LINES_PAGE, ...threads.data }] : [], { pageOf: threadPage, keyOf: threadKey });
  const read = tab === 'pending' ? asks : tab === 'threads' ? threads : null;
  if (top?.kind === 'thread') return <MobileBoardThread key={top.name} api={api} name={top.name} active={active} tops={kept.tops} entry={top} revision={revision} projects={projectNames} recipients={names} undelivered={undelivered} onReply={onReply} submit={submit} onSent={onSent} onConflict={onConflict}
    crew={crew} onOpenMap={onOpenMap} onOpenWindow={onOpenWindow} onShowWorkspace={onShowWorkspace} />;
  if (top?.kind === 'map') return <BoardMapLayer api={api} top={top} kept={kept} under={!active} onOpenThread={onOpenThread} />;
  return <section className="mobile-board mobile-page" aria-label="看板">
    <SegmentedControl aria-label="看板栏目"><Button aria-pressed={tab === 'projects'} onClick={() => onTab('projects')}>项目</Button><Button aria-pressed={tab === 'pending'} onClick={() => onTab('pending')}>待拍板 · {asks.state === 'ok' ? pending.length : '—'}</Button><Button aria-pressed={tab === 'threads'} onClick={() => onTab('threads')}>线 · {linesTabText(threads, lines)}</Button><Button aria-pressed={tab === 'orders'} onClick={() => onTab('orders')}>工单</Button></SegmentedControl>
    {tab === 'projects' && <MobileBoardProjects api={api} active={active} asks={asks} counts={counts} projects={projects} crew={crew} onTab={onTab} onOpenMap={onOpenMap} onOpenThread={onOpenThread} />}
    {tab === 'orders' && <InspectorOrders mobile api={api} open={active} connected={connected} onOpen={onOpenOrder} statusPanels orderRows={crew.orderRows} orderSequences={crew.orderSequences} refreshOrders={crew.refreshOrders} providers={crew.providers} agents={crew.agents} avatars={crew.avatars} workspaces={crew.workspaces} sideWindows={crew.sideWindows} />}
    {tab === 'pending' && <MobileReviewOrders api={api} active={active} revision={revision} workspaces={crew.workspaces} agents={crew.agents} onOpen={onOpenOrder} />}
    {read?.state === 'loading' && <div className="mobile-board-state"><LoadingState as="div"><h2>正在读取…</h2><p>马上就好。</p></LoadingState></div>}
    {read?.state === 'error' && <div className="mobile-board-state"><ErrorState as="div"><h2>{tab === 'pending' ? '待拍板读不到' : '线读不到'}</h2><p>{tab === 'pending' ? '这不是没有待拍板，线那一栏仍可以看。' : '等下再试，待拍板那一栏仍可以看。'}</p></ErrorState><Button onClick={read.reload}>再试一次</Button></div>}
    {read?.state === 'offline' && <div className="mobile-board-state"><ErrorState as="div"><h2>家里连不上</h2><p>已有内容先留着，连上后会补读。</p></ErrorState><Button onClick={read.reload}>再试一次</Button></div>}
    {read?.data && (tab === 'pending' ? <>
      {!pending.length && read.state === 'ok' ? <div className="mobile-board-state"><EmptyState as="div"><h2>没有等你拍的事</h2><p>线上有人问你，就会出现在这里。</p></EmptyState></div> : <><h2 className="mobile-pending-heading">等你拍板<small> · {pending.length} · 等得最久的在前</small></h2><div className="mobile-board-list">{pending.map(ask => <MobilePendingCard key={ask.id} api={api} submit={submit} onSent={onSent} onConflict={onConflict} ask={ask} recipients={names} sides={crew.sideWindows} missed={undelivered[ask.id]} onOpenThread={onOpenThread} onReply={onReply} />)}</div></>}
    </> : <>
      {!lines.rows.length && lines.nextCursor == null && read.state === 'ok' && <div className="mobile-board-state"><EmptyState as="div"><h3>还没有没结的公共主线</h3></EmptyState></div>}
      <div className="mobile-board-list mobile-thread-list">{lines.rows.map(thread => <button className="mobile-board-card mobile-thread-card" key={thread.name} onClick={() => onOpenThread(thread.name)}>
        <span className="mobile-thread-meta"><span>{[projectNames.find(project => project.id === thread.project)?.name || thread.project || '没归项目', thread.holder].filter(Boolean).join(' · ')}</span><span className={`mobile-thread-status ${threadStatusClass(thread.status)}`}>{threadStatusText(thread.status)}</span></span>
        <strong>{thread.name}</strong>
        {thread.progress?.total ? <span className="mobile-thread-progress"><span>{stepText(thread.progress)}</span><progress max="100" value={percent(thread.progress)} aria-label="主线进度" /><span>{percent(thread.progress)}%</span></span> : <small>{stepText(thread.progress)}</small>}
        <span className="mobile-thread-next">{threadDiscussing(thread) ? '现在' : '下一步'}：{thread.next || '还没写'}</span>
      </button>)}</div>
      <PageMore pages={lines} />
      <p className="mobile-board-boundary">项目的新建、修改和归档，以及私有线、盯梢和没归到项目里的线，请去电脑操作。</p>
    </>)}
  </section>;
}
