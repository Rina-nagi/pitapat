import React, { useRef } from 'react';
import Button from '../src/Button.jsx';
import { ErrorState, LoadingState } from '../src/StatusMessage.jsx';
import BoardProjects from '../src/board/BoardProjects.jsx';
import BoardActiveLines from '../src/board/BoardActiveLines.jsx';
import BoardQueuedWindows from '../src/board/BoardQueuedWindows.jsx';
import { boardTotals, pendingOverview, projectCard } from '../src/board/board-data.js';
import useMobileProjectMaps from './useMobileProjectMaps.js';

const readonlyDiscovery = { mode: 'readonly' };

function ReadProblem({ reads }) {
  const offline = reads.some(read => read.state === 'offline');
  const reload = () => reads.forEach(read => read.reload());
  return <div className="mobile-board-state"><ErrorState as="div">
    <h2>{offline ? '家里连不上' : '项目读不到'}</h2><p>{offline ? '连上后会补读。' : '等下再试，待拍板和线那两栏仍可以看。'}</p>
  </ErrorState><Button onClick={reload}>再试一次</Button></div>;
}

export default function MobileBoardProjects({ api, active, asks, counts, projects, crew, onTab, onOpenMap, onOpenThread }) {
  const linesRef = useRef(null), queuedRef = useRef(null);
  const list = projects.data || [];
  const open = list.filter(project => !project.archived);
  const maps = useMobileProjectMaps({ api, ids: open.map(project => project.id), active: active && projects.state === 'ok' });
  if (!projects.data || !counts.data) {
    const failed = [projects, counts].filter(read => read.state === 'error' || read.state === 'offline');
    return failed.length ? <ReadProblem reads={failed} /> : <div className="mobile-board-state"><LoadingState as="div">正在读取项目、地图和线…</LoadingState></div>;
  }
  if (!maps) return <div className="mobile-board-state"><LoadingState as="div">正在读取项目、地图和线…</LoadingState></div>;
  const totals = boardTotals(list, counts.data);
  const askItems = asks.state === 'ok' ? asks.data : asks.state === 'loading' ? 'loading' : null;
  const route = ({ layer }) => {
    if (layer === 'pending') onTab('pending');
    else (layer === 'active' ? linesRef : queuedRef).current.scrollIntoView({ block: 'start', behavior: 'smooth' });
  };
  return <div className="mobile-board-projects">
    <BoardProjects mobile
      cards={open.map(project => projectCard(project, counts.data, maps[project.id], askItems))}
      totals={totals}
      pendingCount={asks.state === 'ok' ? pendingOverview(asks.data, list).length : null}
      pendingState={asks.state}
      queued={crew.sideWindowQueued}
      discovery={readonlyDiscovery} workspaces={crew.workspaces} archived={[]} api={api}
      onOpenProject={id => onOpenMap(id, open.find(project => project.id === id)?.name || id)}
      onRoute={route} />
    <div ref={linesRef}><BoardActiveLines api={api} total={totals.active} projects={list} enabled={active} onOpenThread={onOpenThread} /></div>
    <div ref={queuedRef}><BoardQueuedWindows queued={crew.sideWindowQueued} workspaces={crew.workspaces} onOpenThread={onOpenThread} /></div>
    <p className="mobile-board-boundary">项目的新建、修改和归档，以及私有线、盯梢和没归到项目里的线，请去电脑操作。</p>
  </div>;
}
