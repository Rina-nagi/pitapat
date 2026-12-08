import { ErrorState } from '../StatusMessage.jsx';
import React, { useState } from 'react';
import Button from '../Button.jsx';
import { useSubmit } from '../useSubmit.js';
import { boardApiErrorMessage } from './board-api-error.js';

export default function ProjectArchives({ api, projects, onRestored }) {
  const [expanded, setExpanded] = useState(false);
  const [restoringId, setRestoringId] = useState(null);
  const { pending, error, run } = useSubmit({ errorText: failure => boardApiErrorMessage(failure, '没能找回来，请再试一次。') });
  const restore = project => run(() => {
    setRestoringId(project.id);
    return api(`/api/projects/${encodeURIComponent(project.id)}/archive`, { method: 'POST', body: { archived: false } });
  }, { onSuccess: () => onRestored() });
  if (!projects.length) return null;
  return <section className="project-archives">
    <Button variant="ghost" size="compact" className="project-fold" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>归档的 {projects.length} 个 {expanded ? '▾' : '▸'}</Button>
    {expanded && <ul>{projects.map(project => <li key={project.id}><span>{project.name} · {project.prefix}</span><Button variant="secondary" size="compact" className="project-restore" disabled={pending} onClick={() => restore(project)}>{pending && restoringId === project.id ? '正在找回…' : '找回来'}</Button></li>)}</ul>}
    {error && <ErrorState>{error}</ErrorState>}
  </section>;
}
