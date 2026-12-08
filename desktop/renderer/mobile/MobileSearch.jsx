import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import Button from '../src/Button.jsx';
import Icon from '../src/Icon.jsx';
import MobileIconButton from '../src/MobileIconButton.jsx';
import SearchHitText, { nameMarks } from '../src/SearchHitText.jsx';
import { EmptyState, ErrorState, LoadingState } from '../src/StatusMessage.jsx';
import { hitChannel } from '../src/SidebarSearchResults.jsx';
import { avatarFor } from '../src/avatars.js';
import { messageTime } from '../src/timeText.js';
import { outdatedDeviceDetail } from './phoneApiVersion.js';
import { matchPhoneWindows, phoneSearchDirectory } from './phoneSearchDirectory.js';
import { unreachableLanes } from './searchPaging.js';
import './mobile-search.css';

const WINDOWS_SHOWN = 3;
const reasons = { offline: '连不上。', failed: '连不上。', outdated: '这台的 App 更新以后才能搜。', unavailable: '这台搜不了。' };

export const laneTrouble = (lane, devices) => lane.status === 'offline' && devices.find(device => device.id === lane.deviceId)?.detail === outdatedDeviceDetail ? 'outdated' : lane.status;

function SearchHead({ state, search, under, onCancel }) {
  const field = useRef(null);
  useEffect(() => { if (!under && !state.text) field.current?.focus(); }, []);
  return <header className="mobile-search-head" role="search">
    <label className="mobile-search-field"><Icon name="search" size={16} /><input ref={field} type="search" enterKeyHint="search" aria-label="搜窗口和聊天记录" placeholder="搜索" value={state.text} onChange={event => search.search(event.target.value)} />
      {state.text && <MobileIconButton label="清空" onClick={() => { search.search(''); field.current?.focus(); }}><Icon name="close" size={12} /></MobileIconButton>}</label>
    <Button variant="ghost" onClick={onCancel}>取消</Button>
  </header>;
}

function DeviceChips({ devices, state, search }) {
  const status = new Map(state.lanes.map(lane => [lane.deviceId, lane.status]));
  const chips = [{ id: null, name: '全部设备' }, ...devices];
  return <div className="mobile-search-devices" role="group" aria-label="只看某台设备">{chips.map(device => <Button key={device.id ?? ''} size="compact" aria-pressed={state.only === device.id}
    disabled={device.id !== null && (status.get(device.id) ?? 'ok') !== 'ok'} onClick={() => search.only(device.id)}>{state.only === device.id && '✓ '}{device.name}</Button>)}</div>;
}

function DeviceNotes({ lanes, devices, onRetry }) {
  return lanes.filter(lane => lane.status !== 'ok' || lane.indexing).map(lane => {
    const trouble = laneTrouble(lane, devices);
    return <p key={lane.deviceId} className="mobile-search-note" role="status"><strong>{lane.name}</strong>
      {lane.status === 'ok' ? '还在整理以前的聊天记录，这台的结果可能不全。' : `没搜到：${reasons[trouble]}`}
      {(trouble === 'offline' || trouble === 'failed') && <Button size="compact" onClick={() => onRetry(lane.deviceId)}>重试</Button>}</p>;
  });
}

function WindowSection({ windows, query, expanded, onExpand, onOpenWindow }) {
  if (!windows.length) return null;
  return <section className="mobile-search-section" aria-label="窗口">
    <h3><span>窗口</span><small>{windows.length} 个</small></h3>
    {(expanded ? windows : windows.slice(0, WINDOWS_SHOWN)).map(entry => <Button key={`${entry.deviceId}:${entry.id}`} variant="row" className="mobile-search-row" onClick={() => onOpenWindow(entry)}>
      <img src={entry.avatar} alt="" />
      <span className="mobile-search-text"><SearchHitText className="mobile-search-name" text={entry.name} marks={nameMarks(entry.name, query)} />
        <small>{entry.deviceName} · {entry.side ? '副窗' : '主窗'}{entry.collected && <span className="mobile-search-badge">已收起</span>}</small></span>
    </Button>)}
    {!expanded && windows.length > WINDOWS_SHOWN && <Button variant="ghost" size="compact" onClick={onExpand}>再显示 {windows.length - WINDOWS_SHOWN} 个</Button>}
  </section>;
}

function hitSender(hit, entry, channel) {
  if (hit.role === 'user') return '你';
  if (hit.sender) return entry?.windows?.find(window => window.id === hit.sender)?.name || hit.sender;
  return channel.tag ? null : channel.name;
}

function HitRow({ hit, entry, deviceName, onOpenHit }) {
  const channel = hitChannel(hit, entry);
  return <Button variant="row" className="mobile-search-row mobile-search-hit" onClick={() => onOpenHit(hit)}>
    <img src={channel.avatar || avatarFor(hit.windowId || channel.name, undefined, channel.name)} alt="" />
    <span className="mobile-search-text">
      <span className="mobile-search-line">{channel.tag && <span className="mobile-search-badge">{channel.tag}</span>}<span className="mobile-search-name">{channel.name}</span>{channel.archived && <span className="mobile-search-badge">已归档</span>}<time>{messageTime(hit.ts)}</time></span>
      <small>{[deviceName, hitSender(hit, entry, channel)].filter(Boolean).join(' · ')}</small>
      <SearchHitText className="mobile-search-snippet" text={hit.snippet} marks={hit.marks} />
    </span>
  </Button>;
}

function useLoadMore(state, search, under, paused) {
  const sentinel = useRef(null);
  useEffect(() => {
    const node = sentinel.current;
    if (under || !node || state.end || state.loadingMore || !state.ready || paused) return;
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) search.more(); });
    observer.observe(node);
    return () => observer.disconnect();
  }, [under, state.end, state.loadingMore, state.ready, state.hits.length, search, paused]);
  return sentinel;
}

function MessageSection({ state, search, devices, directory, under, onOpenHit, onRetry }) {
  const unreachable = unreachableLanes(state, devices);
  const sentinel = useLoadMore(state, search, under, unreachable.length > 0);
  const inScope = state.lanes.filter(lane => state.only === null || lane.deviceId === state.only);
  const skipped = inScope.filter(lane => lane.status !== 'ok').map(lane => lane.name);
  const searched = inScope.filter(lane => lane.status === 'ok').map(lane => lane.name);
  const names = new Map(state.lanes.map(lane => [lane.deviceId, lane.name]));
  const stuck = state.lanes.filter(lane => lane.pageFailed && state.waiting.includes(lane.deviceId));
  const counted = state.total === null ? '' : `共 ${state.total} 条`;
  return <section className="mobile-search-section" aria-label="消息">
    <h3><span>消息</span><small>{[counted, skipped.length > 0 && `（不含${skipped.join('、')}）`].filter(Boolean).join('')}{counted || skipped.length ? ' · ' : ''}新的在前</small></h3>
    {state.hits.map(hit => <HitRow key={`${hit.deviceId}:${hit.id}`} hit={hit} entry={directory.get(hit.deviceId)} deviceName={names.get(hit.deviceId)} onOpenHit={onOpenHit} />)}
    {state.end && !state.hits.length && searched.length > 0 && <EmptyState as="div">{skipped.length ? `${searched.join('、')}里没有` : '说过的话里没有'}</EmptyState>}
    {unreachable.map(lane => <ErrorState key={lane.deviceId} as="div">{lane.name}连不上，后面的等它连上再加载 <Button size="compact" onClick={() => onRetry(lane.deviceId)}>重试</Button></ErrorState>)}
    {stuck.map(lane => <ErrorState key={lane.deviceId} as="div">{lane.name}后面的没加载出来 <Button size="compact" onClick={search.more}>重试</Button></ErrorState>)}
    {state.loadingMore && <LoadingState as="div">正在加载更多</LoadingState>}
    {state.end && state.hits.length > 0 && <p className="mobile-search-end">{state.total === null ? '到底了' : `到底了 · 共 ${state.total} 条`}</p>}
    {!stuck.length && <div ref={sentinel} className="mobile-search-sentinel" />}
  </section>;
}

// 从窗口退回来时搜索页是重新挂的：滚到哪、窗口段展没展开记在层外，词对得上才放回去。
function useRemembered(memory, scope, under) {
  const scroller = useRef(null);
  const same = memory.current.scope === scope;
  const [expanded, setExpanded] = useState(same && memory.current.expanded);
  useLayoutEffect(() => { if (same && scroller.current) scroller.current.scrollTop = memory.current.top; }, []);
  useEffect(() => {
    if (under || memory.current.scope === scope) return;
    memory.current = { scope, top: 0, expanded: false };
    setExpanded(false);
  }, [scope, under]);
  const expand = () => { setExpanded(true); if (!under) memory.current = { ...memory.current, expanded: true }; };
  const onScroll = event => { if (!under) memory.current = { ...memory.current, top: event.currentTarget.scrollTop }; };
  return { scroller, expanded, expand, onScroll };
}

export default function MobileSearch({ search, state, memory, devices, groups, homeCrew, states, groupName, meetings, under, onCancel, onRetry, onOpenHit, onOpenWindow }) {
  const [remote, setRemote] = useState(null);
  const kept = useRemembered(memory, `${state.query}\n${state.only}`, under);
  const windows = matchPhoneWindows(groups, state.query, state.only);
  const directory = phoneSearchDirectory({ devices, homeCrew, states, groupName, meetings });
  const nothing = state.ready && !state.hits.length && state.end && !windows.length && state.lanes.every(lane => lane.status === 'ok' || (state.only !== null && lane.deviceId !== state.only));
  const enabled = devices.filter(device => device.enabled !== false);
  const openHit = hit => setRemote(onOpenHit(hit) === 'remote-group' ? state.query : null);
  return <section ref={kept.scroller} className="mobile-search" aria-label="搜索" onScroll={kept.onScroll}>
    <SearchHead state={state} search={search} under={under} onCancel={onCancel} />
    {enabled.length > 1 && <DeviceChips devices={enabled} state={state} search={search} />}
    {state.query && <div className="mobile-search-results">
      <DeviceNotes lanes={state.lanes} devices={devices} onRetry={onRetry} />
      {remote === state.query && <p className="mobile-search-note" role="status">手机上只能打开家这台的群和会议。</p>}
      {nothing ? <EmptyState as="div">窗口名字和说过的话里都没有。只搜文字消息，工具的输出和附件不在里面，换个词试试。</EmptyState> : <>
        <WindowSection windows={windows} query={state.query} expanded={kept.expanded} onExpand={kept.expand} onOpenWindow={onOpenWindow} />
        {state.ready ? <MessageSection state={state} search={search} devices={devices} directory={directory} under={under} onOpenHit={openHit} onRetry={onRetry} /> : <LoadingState as="div">正在搜聊天记录…</LoadingState>}
      </>}
    </div>}
  </section>;
}
