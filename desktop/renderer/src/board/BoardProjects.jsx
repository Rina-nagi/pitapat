// 项目层：顶上三格入口（施工中的线 / 待拍板 / 排队中的窗）+ 每个项目一张卡。
import React from 'react';
import Button from '../Button.jsx';
import { EmptyState, ErrorState, LoadingState } from '../StatusMessage.jsx';
import ProjectCard from './ProjectCard.jsx';
import ProjectDiscoveryConsent from './ProjectDiscoveryConsent.jsx';
import ProjectCandidates from './ProjectCandidates.jsx';
import ProjectArchives from './ProjectArchives.jsx';
import UngroupedCard from './UngroupedCard.jsx';
import { queuedGroupCount } from './board-side-window.js';

export default function BoardProjects({ cards, totals, pendingCount, pendingState, queued, onOpenProject, onRoute, discovery, workspaces, onAdd, onEdit, onArchive, archived, api, onRefresh, ungrouped, onOpenUngrouped, mobile }) {
  const writable = discovery.mode === 'local';
  const candidates = <ProjectCandidates discovery={discovery} hasProjects={!!cards.length} workspaces={workspaces} onAdd={onAdd} />;
  return <div className="board-projects">
    <ProjectDiscoveryConsent discovery={discovery} />
    {!cards.length && candidates}
    <div className="summary-strip">
      <Button variant="card" type="button" className="metric" data-layer="active" onClick={() => onRoute({ layer: 'active' })}><small>施工中的线</small><strong>{totals.active}</strong><span>跨 {totals.activeProjects} 个项目 · 讨论中的不单数</span></Button>
      <Button variant="card" type="button" className="metric" data-layer="pending" onClick={() => onRoute({ layer: 'pending' })}><small>待拍板</small><strong>{pendingState === 'loading' ? <LoadingState as="span">读取中</LoadingState> : pendingCount === null ? <ErrorState as="span">读不到</ErrorState> : pendingCount}</strong><span>集中看所有待拍板</span></Button>
      <Button variant="card" type="button" className="metric" data-layer="queued" onClick={() => onRoute({ layer: 'queued' })}><small>排队中的窗</small><strong>{queuedGroupCount(queued) ?? '读不到'}</strong><span>{Array.isArray(queued) ? '工作区满了会排在这里' : '副窗状态没读到'}</span></Button>
    </div>
    {!cards.length && <div className="board-state"><EmptyState as="section"><h2>还没有项目</h2><p>项目出来以后，这里按项目看功能地图、每条线的进度和所有待拍板。</p></EmptyState></div>}
    <div className="project-grid">
      {cards.map(card => ProjectCard({ key: card.project.id, card, onOpen: () => onOpenProject(card.project.id), onEdit: writable ? onEdit : undefined, onArchive, mobile }))}
      {ungrouped && <UngroupedCard items={ungrouped} onOpen={onOpenUngrouped} />}
    </div>
    {cards.length > 0 && candidates}
    {writable && <ProjectArchives api={api} projects={archived} onRestored={onRefresh} />}
  </div>;
}
