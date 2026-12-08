// 项目卡：条线数、待拍板件数、项目进度（后台 progress，⛔ 界面另算）。
// 没有地图写「还没地图」，讨论中的主线单列条数。
import React from 'react';
import Button from '../Button.jsx';
import { percent } from './board-data.js';

function metricsLine(card, pct) {
  const pending = card.pendingState === 'loading' ? '待拍板读取中' : card.pendingState === 'failed' ? '待拍板读不到' : card.pendingItems ? `${card.pendingItems} 待拍板` : '';
  const map = card.mapFailed ? '地图读不到' : card.hasMap ? `地图 ${pct}%` : '还没地图';
  return [`${card.lineCount} 条线`, pending, card.discussionCount ? `${card.discussionCount} 讨论中` : '', map].filter(Boolean).join(' · ');
}

export default function ProjectCard({ card, onOpen, onEdit, onArchive, mobile }) {
  const pct = card.hasMap ? percent(card.progress) : null;
  if (mobile) return <article key={card.project.id} className="project-card">
    <Button variant="ghost" className="project-card-open" onClick={onOpen}>
      <h3>{card.project.name || card.project.id}</h3><small className="project-metrics-line">{metricsLine(card, pct)}</small>
    </Button>
  </article>;
  return <article key={card.project.id} className="project-card">
    <Button variant="ghost" className="project-card-open" onClick={onOpen}>
    <div className="project-card-head">
      <h3>{card.project.name || card.project.id}</h3>
    </div>
    {pct !== null && <span className="progress project-progress" aria-label={`${pct}%`}><i style={{ width: `${pct}%` }} /></span>}
    <div className="project-metrics">
      <span><strong>{card.lineCount}</strong>条线</span>
      {card.pendingState === 'loading'
        ? <span className="muted">待拍板读取中</span>
        : card.pendingState === 'failed'
          ? <span><strong>！</strong>待拍板读不到</span>
          : <span><strong>{card.pendingItems}</strong>待拍板</span>}
      {card.mapFailed
        ? <span><strong>！</strong>地图读不到</span>
        : card.hasMap
          ? <span><strong>{pct}%</strong>项目进度<small>{card.progress?.done || 0} / {card.progress?.total || 0} 地图项</small></span>
          : <span><strong>—</strong>还没地图</span>}
      {!!card.discussionCount && <span><strong>{card.discussionCount}</strong>条讨论中</span>}
    </div>
    </Button>
    {onEdit && <details className="project-card-menu">
      <summary aria-label={`${card.project.name}项目操作`}>⋯</summary>
      <div>
        <Button variant="menu" size="compact" className="project-card-rename" onClick={() => onEdit(card.project, 'name')}>改名</Button>
        <Button variant="menu" size="compact" className="project-card-prefix" onClick={() => onEdit(card.project, 'prefix')}>改单号前缀</Button>
        <Button variant="menu" size="compact" className="project-card-archive" onClick={() => onArchive(card.project)}>归档</Button>
      </div>
    </details>}
  </article>;
}
