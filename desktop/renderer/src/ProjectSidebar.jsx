import React, { useEffect, useRef, useState } from 'react';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import { FolderIcon } from '@phosphor-icons/react/dist/csr/Folder';
import Button from './Button.jsx';
import IconButton from './IconButton.jsx';
import ProjectSidebarThread from './ProjectSidebarThread.jsx';
import { projectSidebarGroups, sidebarThreads } from './projectSidebarData.js';
import { useKnownSides } from './sideDirectory.js';
import Tooltip from './Tooltip.jsx';
import SidebarPageMore from './SidebarPageMore.jsx';
import './project-sidebar.css';

export default function ProjectSidebar({ data, client, crew, selected, mobile, onOpenWindow, onOpenBoard }) {
  const [collapsed, setCollapsed] = useState({}), [restOpen, setRestOpen] = useState({});
  const root = useRef(null);
  useEffect(() => {
    if (data.focusProject === null) return;
    setCollapsed(state => ({ ...state, [data.focusProject]: false }));
    const target = [...(root.current?.querySelectorAll('[data-project]') || [])].find(node => node.dataset.project === data.focusProject);
    target?.scrollIntoView({ block: 'nearest' });
  }, [data.focusProject]);
  const errors = [data.projects, data.threads, data.asks].map(read => read.error).filter(Boolean);
  useKnownSides(crew.sideDirectory, [], sidebarThreads(data.threads.items).map(thread => thread.name));
  const groups = projectSidebarGroups(data.projects.items, data.threads.items, crew.sideWindows, data.asks.items, crew.workspaces, crew.agents);
  return <div className="project-sidebar" ref={root} aria-label="按项目看线程和窗口">
    {crew.transport !== 'ready' && <ErrorState>设备没连上，已读到的内容先保留；连上后会重读。</ErrorState>}
    {!!errors.length && <div><ErrorState>{errors.join('\n')}</ErrorState><Button size="compact" onClick={data.retry}>重试</Button></div>}
    {crew.sideWindows === null && <div><ErrorState>副窗清单还没读到。</ErrorState><Button size="compact" onClick={crew.refreshSideWindows}>重试</Button></div>}
    {crew.transport === 'ready' && (data.projects.loading && !data.projects.loaded || data.threads.loading && !data.threads.loaded) && <LoadingState>正在读取项目和主线</LoadingState>}
    {groups.map(project => <section className="project-sidebar-project" key={project.id} data-project={project.id}>
      <div className="project-sidebar-heading"><Tooltip text={project.name}><Button variant="ghost" size="compact" className="project-sidebar-toggle" aria-expanded={!collapsed[project.id]} onClick={() => setCollapsed(state => ({ ...state, [project.id]: !state[project.id] }))}><FolderIcon className="project-sidebar-icon" size={16} weight="light" aria-hidden="true" /><span className="project-sidebar-name">{project.name}</span><small>{project.lines.length}</small></Button></Tooltip>{project.id && onOpenBoard && (mobile ? <Button variant="link" size="compact" className="project-sidebar-board-link" aria-label={`在看板里打开${project.name}`} onClick={() => onOpenBoard({ layer: 'map', project: project.id })}>看板 ›</Button>
        : <IconButton aria-label={`在看板里打开${project.name}`} onClick={() => onOpenBoard({ layer: 'map', project: project.id })}><span aria-hidden="true">↗</span></IconButton>)}</div>
      {!collapsed[project.id] && <>
        {!project.id ? project.lines.map(line => <ProjectSidebarThread key={line.thread.name} line={line} data={data} client={client} crew={crew} selected={selected} onOpenWindow={onOpenWindow} onOpenBoard={onOpenBoard} />) : ['doing', 'ask', 'rest'].map(kind => {
          const lines = project.lines.filter(line => line.group === kind);
          if (!lines.length) return null;
          const title = kind === 'doing' ? '进行中' : kind === 'ask' ? '等你拍' : '其余';
          return <div className={`project-sidebar-group ${kind}`} key={kind}>
            {kind === 'rest' ? <Button variant="disclosure" size="compact" className="project-rest-toggle" aria-expanded={!!restOpen[project.id]} onClick={() => setRestOpen(state => ({ ...state, [project.id]: !state[project.id] }))}>{title} · {lines.length}</Button> : <h3>{title} · {lines.length}</h3>}
            {(kind !== 'rest' || restOpen[project.id]) && lines.map(line => <ProjectSidebarThread key={line.thread.name} line={line} data={data} client={client} crew={crew} selected={selected} onOpenWindow={onOpenWindow} onOpenBoard={onOpenBoard} />)}
          </div>;
        })}
        {!project.lines.length && data.threads.loaded && <EmptyState>还没有线</EmptyState>}
      </>}
    </section>)}
    {data.projects.loaded && data.threads.loaded && !groups.length && data.threads.nextCursor == null && <EmptyState>还没有项目和线</EmptyState>}
    <SidebarPageMore read={data.threads} onMore={data.moreThreads} />
  </div>;
}
