import React, { Activity } from 'react';
import ProjectSidebar from '../src/ProjectSidebar.jsx';
import useProjectSidebar from '../src/useProjectSidebar.js';

export default function MobileProjects({ client, crew, shown, active, onOpenWindow, onOpenBoard }) {
  const data = useProjectSidebar(client, shown && active && crew.transport === 'ready');
  const threads = { ...data.threads, items: data.threads.items.filter(thread => thread.space !== 'private' && !thread.archived_at) };
  const openBoard = route => onOpenBoard(route.layer === 'thread' ? { kind: 'thread', name: route.name }
    : { kind: 'map', project: route.project, name: data.projects.items.find(project => project.id === route.project)?.name || route.project, item: null });
  return <Activity mode={shown ? 'visible' : 'hidden'}><div className="mobile-page"><section className="mobile-projects" aria-label="Project">
    <ProjectSidebar mobile data={{ ...data, threads }} client={client} crew={crew} onOpenWindow={onOpenWindow} onOpenBoard={openBoard} />
  </section></div></Activity>;
}
