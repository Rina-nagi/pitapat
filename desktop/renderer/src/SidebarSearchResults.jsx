import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import Button from './Button.jsx';
import ContextMenu from './ContextMenu.jsx';
import SearchHitText, { nameMarks } from './SearchHitText.jsx';
import Tooltip from './Tooltip.jsx';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import { matchWindows } from './windowDirectory.js';
import { avatarFor } from './avatars.js';
import { messageTime } from './timeText.js';

const WINDOWS_SHOWN = 3;
const missing = { offline: '连不上。', failed: '连不上。', outdated: '版本旧，更新到新版以后就能搜。', unavailable: '这台搜不了。' };

export function hitChannel(hit, entry) {
  if (hit.kind === 'group') return { tag: '群', name: entry?.groupName || '工单群' };
  if (hit.kind === 'meeting') return { tag: '会议', name: entry?.meetings?.[hit.meetingId] || '会议' };
  const known = entry?.windows?.find(window => window.id === hit.windowId);
  return { tag: null, name: hit.windowName || known?.name || hit.windowId, archived: !hit.windowName, avatar: known?.avatar };
}

function hitSender(hit, entry, channel) {
  if (hit.role === 'user') return '你';
  if (hit.sender) return entry?.windows?.find(window => window.id === hit.sender)?.name || hit.sender;
  return channel.tag ? null : channel.name;
}

function DeviceNotes({ lanes, search, onDevicePage }) {
  return lanes.filter(lane => lane.status !== 'ok' || lane.indexing).map(lane => <p key={lane.deviceId} className="sidebar-search-note" role="status">
    <strong>{lane.name}</strong>
    {lane.status === 'ok' ? '还在整理以前的聊天记录，这台的结果可能不全；整理完会自己变全，不用管它。' : `没搜到：${missing[lane.status]}`}
    {(lane.status === 'offline' || lane.status === 'failed') && <Button variant="link" size="compact" onClick={() => search.retry(lane.deviceId)}>重试</Button>}
    {lane.status === 'outdated' && <Button variant="link" size="compact" onClick={() => onDevicePage(lane.deviceId)}>去设备页</Button>}
  </p>);
}

function DeviceFilter({ state, search }) {
  const [menu, setMenu] = useState(null);
  const current = state.lanes.find(lane => lane.deviceId === state.only)?.name || '全部设备';
  const items = [{ label: `${state.only === null ? '✓ ' : ''}全部设备`, onSelect: () => search.only(null) },
    ...state.lanes.map(lane => {
      const note = lane.status === 'ok' ? lane.total === null ? '' : `${lane.total} 条` : missing[lane.status].replace(/。$/, '');
      return { label: `${state.only === lane.deviceId ? '✓ ' : ''}${lane.name}${note ? ` · ${note}` : ''}`, disabled: lane.status !== 'ok', onSelect: () => search.only(lane.deviceId) };
    })];
  return <p className="sidebar-search-scope">在 <Button variant="disclosure" size="compact" aria-haspopup="menu" onClick={event => setMenu({ anchor: event.currentTarget, type: 'click' })}>{current}</Button> 里搜
    {menu && <ContextMenu request={menu} label="只看某台设备" items={items} onClose={() => setMenu(null)} />}</p>;
}

function WindowSection({ windows, query, onOpenWindow }) {
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? windows : windows.slice(0, WINDOWS_SHOWN);
  return <section className="sidebar-search-section" aria-label="窗口">
    <h3><span>窗口</span><small>{windows.length} 个</small></h3>
    {windows.length ? shown.map(entry => <Tooltip key={`${entry.deviceId}:${entry.id}`} text={entry.name}><Button variant="row" className="sidebar-search-row" onClick={() => onOpenWindow(entry)}>
      <img src={entry.avatar} alt="" />
      <span className="sidebar-search-text"><SearchHitText className="sidebar-search-name" text={entry.name} marks={nameMarks(entry.name, query)} />
        <small>{entry.deviceName} · {entry.side ? '副窗' : '主窗'}{entry.collected && <span className="sidebar-search-badge">已收起</span>}</small></span>
    </Button></Tooltip>) : <EmptyState as="div">没有名字对上的</EmptyState>}
    {!expanded && windows.length > WINDOWS_SHOWN && <Button variant="link" size="compact" onClick={() => setExpanded(true)}>再显示 {windows.length - WINDOWS_SHOWN} 个</Button>}
  </section>;
}

function HitRow({ hit, entry, deviceName, onOpenHit }) {
  const channel = hitChannel(hit, entry), sender = hitSender(hit, entry, channel);
  return <Tooltip text={channel.name}><Button variant="row" className="sidebar-search-row sidebar-search-hit" onClick={() => onOpenHit(hit)}>
    <img src={channel.avatar || avatarFor(hit.windowId || channel.name, undefined, channel.name)} alt="" />
    <span className="sidebar-search-text">
      <span className="sidebar-search-line">{channel.tag && <span className="sidebar-search-badge">{channel.tag}</span>}<span className="sidebar-search-name">{channel.name}</span>{channel.archived && <span className="sidebar-search-badge">已归档</span>}<time>{messageTime(hit.ts)}</time></span>
      <small>{[deviceName, sender].filter(Boolean).join(' · ')}</small>
      <SearchHitText className="sidebar-search-snippet" text={hit.snippet} marks={hit.marks} />
    </span>
  </Button></Tooltip>;
}

function useLoadMore(state, search) {
  const sentinel = useRef(null);
  useEffect(() => {
    const node = sentinel.current;
    if (!node || state.end || state.loadingMore || !state.ready) return;
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) search.more(); });
    observer.observe(node);
    return () => observer.disconnect();
  }, [state.end, state.loadingMore, state.ready, state.hits.length, search]);
  return sentinel;
}

function MessageSection({ state, search, byDevice, onOpenHit }) {
  const sentinel = useLoadMore(state, search);
  const skipped = state.lanes.filter(lane => lane.status !== 'ok' && (state.only === null || lane.deviceId === state.only)).map(lane => lane.name);
  const names = new Map(state.lanes.map(lane => [lane.deviceId, lane.name]));
  const stuck = state.lanes.filter(lane => lane.pageFailed && state.waiting.includes(lane.deviceId));
  return <section className="sidebar-search-section" aria-label="消息">
    <h3><span>消息</span><small>{state.total !== null && <>共 {state.total} 条</>}{skipped.length > 0 && `（不含${skipped.join('、')}）`}{(state.total !== null || skipped.length > 0) && ' · '}新的在前</small></h3>
    {state.hits.map(hit => <HitRow key={`${hit.deviceId}:${hit.id}`} hit={hit} entry={byDevice.get(hit.deviceId)} deviceName={names.get(hit.deviceId)} onOpenHit={onOpenHit} />)}
    {!state.hits.length && state.end && <EmptyState as="div">说过的话里没有</EmptyState>}
    {stuck.map(lane => <ErrorState key={lane.deviceId} as="div">{lane.name}后面的没加载出来 <Button size="compact" onClick={search.more}>重试</Button></ErrorState>)}
    {state.loadingMore && <LoadingState as="div">正在加载更多</LoadingState>}
    {state.end && state.hits.length > 0 && <p className="sidebar-search-end">到底了{state.total !== null && <> · 共 {state.total} 条</>}</p>}
    {!stuck.length && <div ref={sentinel} className="sidebar-search-sentinel" />}
  </section>;
}

export default function SidebarSearchResults({ state, search, directory, devices, onOpenHit, onOpenWindow, onDevicePage }) {
  const byDevice = useSyncExternalStore(directory.subscribe, directory.snapshot);
  const windows = matchWindows(byDevice, devices, state.query, state.only);
  const nothing = state.ready && state.end && !state.hits.length && !windows.length;
  return <div className="sidebar-scroll sidebar-search-results" aria-label="搜索结果">
    {state.lanes.length > 1 && <DeviceFilter state={state} search={search} />}
    <DeviceNotes lanes={state.lanes} search={search} onDevicePage={onDevicePage} />
    {nothing ? <EmptyState as="div">窗口名字和说过的话里都没有。只搜文字消息，工具的输出和附件不在里面。</EmptyState> : <>
      <WindowSection key={`${state.query}:${state.only}`} windows={windows} query={state.query} onOpenWindow={onOpenWindow} />
      {state.ready ? <MessageSection state={state} search={search} byDevice={byDevice} onOpenHit={onOpenHit} /> : <LoadingState as="div">正在搜聊天记录…</LoadingState>}
    </>}
  </div>;
}
