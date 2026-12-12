import React, { useMemo } from 'react';
import Button from '../src/Button.jsx';
import { EmptyState, ErrorState, LoadingState } from '../src/StatusMessage.jsx';
import { orderStatusText } from '../src/orderStatus.js';
import { pendingOverview, percent, planView, threadLogTime } from '../src/board/board-data.js';
import { threadAwaitingFinish, threadDiscussing, threadFinished, threadLogPhase, threadStatusText } from '../src/board/thread-words.js';
import useMapItemText from '../src/board/useMapItemText.js';
import BoardThreadActions from '../src/board/BoardThreadActions.jsx';
import ThreadDiscussionCard from '../src/board/ThreadDiscussionCard.jsx';
import ThreadLog from '../src/board/ThreadLog.jsx';
import { threadLogReader } from '../src/board/threadLogReader.js';
import MobilePendingCard from './MobilePendingCard.jsx';
import { askWindowIds } from '../src/board/ask-names.js';
import { useKnownSides } from '../src/sideDirectory.js';
import useMobileBoardRead from './useMobileBoardRead.js';
import useKeptScroll from './useKeptScroll.js';

function MapLink({ api, detail, projects, onOpenMap }) {
  const { project, map_item: mapItem } = detail;
  const linked = !!project && mapItem != null && mapItem !== '';
  const label = useMapItemText(api, project, mapItem);
  if (!linked) return null;
  const projectName = projects.find(item => item.id === project)?.name || project;
  return <Button variant="link" size="compact" className="mobile-thread-map-link" onClick={() => onOpenMap(project, projectName, mapItem)}>功能地图：{projectName} › {label || `第 ${mapItem} 项`}</Button>;
}

export default function MobileBoardThread({ api, name, active, tops, entry, revision, projects, recipients, undelivered, onReply, submit, onSent, onConflict, crew, onOpenMap, onOpenWindow, onShowWorkspace }) {
  const read = useMobileBoardRead({ api, path: `/api/threads/${encodeURIComponent(name)}`, kind: 'thread', active, revision, poll: true });
  const detail = read.data?.name === name ? read.data : null;
  const plan = planView(detail), pct = percent(detail?.progress), discussing = threadDiscussing(detail);
  const asks = Array.isArray(detail?.asks) ? pendingOverview(detail.asks, projects) : null;
  useKnownSides(crew.sideDirectory, askWindowIds(asks || [], undelivered), []);
  const log = Array.isArray(detail?.log) ? detail.log : [];
  const readLog = useMemo(() => threadLogReader(api, name), [api, name]);
  const { scroller, onScroll } = useKeptScroll(tops, entry, !active);
  return <section ref={scroller} className="mobile-board mobile-board-thread mobile-page" aria-label="线详情" onScroll={onScroll}>
    {read.state === 'loading' && <div className="mobile-board-state"><LoadingState as="div">正在读取这条线…</LoadingState></div>}
    {read.state === 'error' && <div className="mobile-board-state"><ErrorState as="div"><h2>这条线读不到</h2><p>可能已经归档或不在了，可以返回看其他线。</p></ErrorState><Button onClick={read.reload}>再试一次</Button></div>}
    {read.state === 'offline' && <div className="mobile-board-state"><ErrorState as="div"><h2>家里连不上</h2><p>已有内容先留着，连上后会补读。</p></ErrorState><Button onClick={read.reload}>再试一次</Button></div>}
    {detail && <>
      <section className="mobile-board-card mobile-thread-head">
        <div className="mobile-thread-meta"><span>{threadStatusText(detail.status)}</span>{detail.blocked_by && <span>卡住</span>}{threadAwaitingFinish(detail) && <span>等结题</span>}</div>
        <h2>{detail.name}</h2><MapLink api={api} detail={detail} projects={projects} onOpenMap={onOpenMap} />{detail.goal && <p>{detail.goal}</p>}
        {(!discussing || detail.progress?.total > 0) && <><div className="mobile-thread-progress"><progress max="100" value={pct} aria-label="主线进度" /><span>{pct}%</span></div>{detail.progress?.total > 0 && <p className="mobile-board-note">已合 {detail.progress.done || 0} / 共 {detail.progress.total} 项{plan.current && <> · 现在：第 {detail.progress.current_idx} 项{plan.current.orderId ? ` · ${plan.current.orderId}` : ''}</>}</p>}</>}
        <p><b>{discussing ? '现在' : '下一步'}：</b>{detail.next || '还没写'}</p>
        {detail.blocked_by && <p>卡在：{detail.blocked_by}</p>}
        <p className="mobile-board-note">{detail.holder ? `现在在${detail.holder}手里` : '—'}</p>
        {detail.design_doc && <p className="mobile-board-note">方案：{detail.design_doc}</p>}
      </section>
      {detail.kind === 'main' && !threadFinished(detail) && !detail.archived && <section className="mobile-board-card mobile-thread-actions"><h3>在这条线上接着聊</h3>
        <BoardThreadActions api={api} thread={detail} workspaces={crew.workspaces} agents={crew.agents} sideWindows={crew.sideWindows} sideWindowWorkspaces={crew.sideWindowWorkspaces} refreshSideWindows={crew.refreshSideWindows}
          onOpenWindow={onOpenWindow} onNotice={crew.setNotice} onShowWorkspace={onShowWorkspace} rereadable retryable deskHint /></section>}
      <p className="mobile-board-boundary">待拍板可以在这里回。项目的新建、修改和归档，以及私有线、盯梢和没归到项目里的线，请去电脑操作。</p>
      {!discussing && <ThreadDiscussionCard key={detail.name} thread={detail} api={api} />}
      {(!discussing || plan.items.length > 0) && <section className="mobile-board-card"><h3>计划</h3>{!plan.items.length ? <p>这条主线还没写计划。</p> : <ol className="mobile-thread-plan">{plan.items.map(item => <li key={item.key} className={item.current ? 'current' : item.done ? 'done' : ''}><span>{item.seq == null ? '—' : `第 ${item.seq} 项`} · {item.text}</span><small>{item.orderId ? `${item.orderId} · ${item.done && item.orderStatus === 'cancelled' ? '已完成' : item.orderStatus ? orderStatusText(item.orderStatus) : '已挂单'}` : item.handChecked ? '手勾 · 已完成' : '还没开单'}</small></li>)}</ol>}</section>}
      <section className="mobile-thread-asks"><h3>这条线等你拍{asks ? ` · ${asks.length} 件` : ''}</h3>{!asks ? <ErrorState>待拍板读不到，等下再试。</ErrorState> : !asks.length ? <EmptyState>这条线上没有等你拍的。</EmptyState> : asks.map(ask => <MobilePendingCard key={ask.id} api={api} submit={submit} onSent={onSent} onConflict={onConflict} ask={ask} recipients={recipients} sides={crew.sideWindows} missed={undelivered[ask.id]} onReply={onReply} />)}</section>
      {!!detail.branches?.length && <section className="mobile-board-card"><h3>分支</h3>{detail.branches.map(branch => <p className="mobile-thread-branch" key={branch.name}><span>{branch.name}</span><span>{threadStatusText(branch.status)}</span></p>)}</section>}
      <section className="mobile-board-card"><h3>{discussing ? '讨论日志' : '日志'}</h3>{!log.length ? <EmptyState>还没有日志。</EmptyState> : <ThreadLog readPage={readLog} view={`${detail.name}\u0000${threadLogPhase(detail)}`} latest={log} cursor={detail.log_cursor ?? null}
        errorText="更早的日志没能读到。"
        renderEntry={(entry, index) => <div className="mobile-thread-log" key={entry.id ?? index}><small>{threadLogTime(entry)} · {entry.who}</small><p>{entry.what}</p></div>} />}</section>
    </>}
  </section>;
}
