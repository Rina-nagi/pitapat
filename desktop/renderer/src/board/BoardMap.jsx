// 功能地图层：逐行展开下一级；地图和四组主线分入口呈现。
// 「计划：…」只在展开那一项时取那几条线的计划，当前展开项随十秒刷新重取，未展开不预拉。
import { EmptyState, ErrorState, LoadingState } from '../StatusMessage.jsx';
import React from 'react';
import Button from '../Button.jsx';
import SegmentedControl from '../SegmentedControl.jsx';
import { percent } from './board-data.js';
import Tooltip from '../Tooltip.jsx';
import mapLineRow from './MapLineRow.jsx';
import MapThreadTab from './MapThreadTab.jsx';
import useMapLayers from './useMapLayers.js';

function MapReadError({ message }) {
  return <div className="board-state"><ErrorState as="section">
    <h2>地图读不到</h2>
    <p>{message}</p>
  </ErrorState></div>;
}

function layerBody(layer) {
  if (!layer) return { wait: <LoadingState>正在读取地图…</LoadingState> };
  if (layer.state !== 'ok') return { wait: <MapReadError message={layer.state === 'offline' ? '家里连不上' : layer.message} /> };
  return layer;
}

export default function BoardMap({ project, api, onOpenThread, focus, kept }) {
  const map = useMapLayers(api, project.id, focus, kept);
  const { root, view, located } = map;

  if (root.state === 'offline') {
    return <div className="board-state"><ErrorState as="section">
      <h2>家里连不上</h2>
      <p>我们家的线、单和地图都在服务器上。现在看不到最新状态，这里不显示本机那份旧数据。</p>
    </ErrorState></div>;
  }
  if (root.state === 'error') return <MapReadError message={root.message} />;
  if (!root.items) return <LoadingState>正在读取地图…</LoadingState>;

  const planOf = (name) => {
    const entry = map.plans[name];
    if (!entry) return undefined;
    return entry.state === 'ok' ? entry.text : '计划读不到';
  };

  function renderNode(item, depth = 0) {
    const expanded = !!map.open[item.id];
    const body = expanded ? layerBody(map.layers[item.id]) : null;
    const twisty = <span className="map-twisty" aria-hidden="true">{expanded ? '▾' : '▸'}</span>;
    const allDone = depth > 0 && item.children_count > 1 && item.children_done === item.children_count;
    const leaves = depth === 0 && item.children_count ? item.leaf_progress : null;
    const here = located.id === String(item.id);
    return <div key={item.id} ref={here ? located.target : undefined} className={here ? 'map-node map-node-located' : 'map-node'} style={{ '--map-depth': depth }}>
      <Button variant="ghost" className="map-item-head" onClick={() => map.toggle(item)} aria-expanded={expanded}>
        {depth === 0 ? twisty : <span className={`map-check ${item.done ? 'done' : ''}`}>{item.done ? '✓' : ''}</span>}
        <strong>{item.text}{allDone ? `（${item.children_count} 项都做完了）` : ''}</strong>
        {leaves && <Tooltip text={`${leaves.done} / ${leaves.total} 项做完了`}><span className="progress"><i style={{ width: `${percent(leaves)}%` }} /></span></Tooltip>}
        <small>{item.thread_count ? `${item.thread_count} 条线` : depth === 0 ? '还没线' : ''}</small>
        {depth > 0 && twisty}
      </Button>
      {body && (body.wait || <>
        {!!body.threads.length && <div className="line-list">
          {body.threads.map(thread => mapLineRow({ thread, plan: planOf(thread.name), onOpen: onOpenThread }))}
        </div>}
        {body.items.map(child => renderNode(child, depth + 1))}
      </>)}
    </div>;
  }

  return <div className="map-layout">
    <SegmentedControl className="map-views" aria-label="项目内容">
      {[['map', '地图'], ['building', '施工中'], ['discussing', '讨论中'], ['done', '完成'], ['other', '其他']].map(([key, label]) =>
        <Button key={key} aria-pressed={view === key} onClick={() => map.chooseView(key)}>{label}</Button>)}
    </SegmentedControl>
    <section className="map-panel">
      {view === 'map' ? (root.items.length ? root.items.map(item => renderNode(item)) : <EmptyState>还没有功能地图</EmptyState>)
        : <MapThreadTab key={view} api={api} project={project.id} view={view} onOpenThread={onOpenThread} />}
    </section>
  </div>;
}
