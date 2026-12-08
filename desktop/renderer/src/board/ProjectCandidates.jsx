import React, { useState } from 'react';
import Button from '../Button.jsx';
import { EmptyState, ErrorState, LoadingState } from '../StatusMessage.jsx';
import ProjectCandidateCard from './ProjectCandidateCard.jsx';
import { projectSkippedMessage } from './board-api-error.js';

export default function ProjectCandidates({ discovery, hasProjects, workspaces, onAdd }) {
  const [expanded, setExpanded] = useState(false);
  if (discovery.mode === 'readonly') return null;
  if (discovery.status === 'failed') return <section className="project-candidates"><p><ErrorState as="span">这次没找成</ErrorState> <Button variant="secondary" size="compact" className="project-candidates-retry" onClick={discovery.retry}>重试</Button></p></section>;
  if (discovery.status === 'loading') return <LoadingState>正在找项目…</LoadingState>;
  const warnings = discovery.skipped.map(projectSkippedMessage).filter(Boolean);
  const content = <>
    <h2>这些像是项目</h2>
    <div className="project-candidate-grid">
      {discovery.candidates.map(candidate => <ProjectCandidateCard key={candidate.repo} candidate={candidate} workspaces={workspaces} homeDir={discovery.homeDir} onAdd={onAdd} />)}
    </div>
    {!discovery.candidates.length && <EmptyState>这次没有找到新的候选。</EmptyState>}
    {warnings.map((message, index) => <p key={index} className="board-notice">{message}</p>)}
  </>;
  return <section className="project-candidates">
    {hasProjects && <Button variant="ghost" size="compact" className="project-fold" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>还有 {discovery.candidates.length} 个像是项目的 {expanded ? '▾' : '▸'}</Button>}
    {(!hasProjects || expanded) && content}
  </section>;
}
