import React from 'react';
import Button from '../Button.jsx';
import { candidateSources, projectPath } from './board-data.js';

export default function ProjectCandidateCard({ candidate, workspaces, homeDir, onAdd }) {
  return <article className="project-candidate">
    <h3>{candidate.name}</h3>
    <span className="project-repo">{projectPath(candidate.repo, homeDir)}</span>
    <small>{candidateSources(candidate, workspaces)}</small>
    {candidate.dirs.length > 1 && <small>还有 {candidate.dirs.length - 1} 棵工作树</small>}
    <div className="project-candidate-footer">
      {candidate.lastActiveAt && <small>最近：{new Date(candidate.lastActiveAt).toLocaleString()}</small>}
      <Button variant="ghost" size="compact" onClick={() => onAdd(candidate)}>加入</Button>
    </div>
  </article>;
}
