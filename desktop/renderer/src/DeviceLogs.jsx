import React, { useEffect, useState } from 'react';
import useScrollFollow from './scrollFollow.js';
import { createLogStore } from './deviceLogs.js';
import { agentRows } from './deviceStatus.js';
import Field from './Field.jsx';

export function DeviceLogRow({ entry, agents }) {
  return <div className={`device-log-row log-${entry.level}`} data-log-seq={entry.seq}><time dateTime={entry.ts}>{new Date(entry.ts).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time><span className="device-log-who">{entry.agent == null ? '后台' : agents[entry.agent]?.displayName || entry.agent}</span><span className="device-log-text">{entry.level === 'warn' ? <span className="device-log-level">警告 · </span> : entry.level === 'error' ? <span className="device-log-level">报错 · </span> : null}{entry.text}</span></div>;
}

function filterLabel({ who, errors, q }, agents) {
  const id = who.slice(6);
  return [who === 'server' ? '后台自己' : who ? agents[id]?.displayName || id : '全部来源', errors && '只看报错', q && `搜索「${q}」`].filter(Boolean).join(' · ');
}

export default function DeviceLogs({ client, enabled, revision, agents, workspaces, message }) {
  const [store] = useState(() => createLogStore(client)), [state, setState] = useState(store.snapshot);
  const entries = state.revision === revision ? state.entries : [];
  const follow = useScrollFollow({ items: entries, idOf: entry => entry.seq, stickDeps: [enabled], anchorSelector: '[data-log-seq]', anchorScope: state.dataSelection, resetOnAnchorLoss: true });
  const retained = state.revision === revision && state.dataSelection !== null && state.dataSelection !== state.selection;
  useEffect(() => { const unsubscribe = store.subscribe(setState); return () => { unsubscribe(); store.dispose(); }; }, [store]);
  useEffect(() => { store.setContext(enabled, revision); }, [store, enabled, revision]);
  const onScroll = event => {
    if (follow.onScroll() === false) return;
    if (!follow.followRef.current && event.currentTarget.scrollTop <= 4 && !retained && !state.loading && !state.atStart && entries.length) store.older();
  };
  if (!enabled) return message;
  const target = filterLabel(state.filters, agents);
  const feedback = state.revision !== revision || state.loading ? `正在读日志… ${target}` : state.error ? `${target}：${state.error}` : state.atStart ? '已经到日志开头了' : '往上翻，可以看更早的日志';
  return <><div className="device-log-filters"><Field as="select" className="device-log-source" aria-label="筛选日志来源" value={state.filters.who} onChange={event => store.setFilters({ who: event.target.value })}><option value="">全部</option><option value="server">后台自己</option>{agentRows(agents, workspaces).map(({ id, agent }) => <option key={id} value={`agent:${id}`}>{agent.displayName || id}</option>)}</Field><label><input type="checkbox" checked={state.filters.errors} onChange={event => store.setFilters({ errors: event.target.checked })} />只看报错</label><label className="device-log-search"><Field type="search" aria-label="搜索日志" placeholder="搜一个词" value={state.filters.q} onChange={event => store.setFilters({ q: event.target.value })} /></label><label><input type="checkbox" checked={follow.atBottom} onChange={event => event.target.checked ? follow.resetToBottom() : follow.pause()} />跟着最新的</label></div>
    <div className="device-log-feedback" role="status">{feedback}{retained && ` · 下方仍显示「${filterLabel(state.data.filters, agents)}」`}</div>
    <div className="device-log-rows" role="log" aria-label="设备日志" aria-live="off" ref={follow.scrollRef} onScroll={onScroll} onWheel={follow.onWheel} onTouchStart={follow.onTouchStart} onTouchEnd={follow.onTouchEnd} onTouchCancel={follow.onTouchCancel} onPointerDown={follow.onPointerDown} onKeyDown={follow.onKeyDown}>{entries.map(entry => <DeviceLogRow key={entry.seq} entry={entry} agents={agents} />)}{state.revision === revision && !state.loading && !entries.length && !state.error && <p className="device-note">没有符合条件的日志</p>}</div></>;
}
