// 项目与线程看板：页签、面包屑、层间跳转、10 秒只刷当前层、加载/断连。
// 读状态三态分清：成功为空（还没地图/还没有）、请求失败（读不到，⛔ 说成没有）、家里连不上（整页离线，恢复后要回得来）。
// 待拍板件数/列表一律读 /api/asks（详情那块读详情的 asks 键）；显示名名单进需要它的层读一次，⛔ 轮询带它。
import { ErrorState, LoadingState } from '../StatusMessage.jsx';
import Button from '../Button.jsx';
import React, { useState } from 'react';
import { useSubmitEach } from '../useSubmit.js';
import BoardProjects from './BoardProjects.jsx';
import BoardActiveLines from './BoardActiveLines.jsx';
import BoardQueuedWindows from './BoardQueuedWindows.jsx';
import BoardMap from './BoardMap.jsx';
import BoardThread from './BoardThread.jsx';
import { threadDiscussing, threadFinished } from './thread-words.js';
import BoardPending from './BoardPending.jsx';
import BoardIdea from './BoardIdea.jsx';
import BoardThreadActions from './BoardThreadActions.jsx';
import BoardSettings from './BoardSettings.jsx';
import BoardPrivate from './BoardPrivate.jsx';
import BoardWatches from './BoardWatches.jsx';
import AskReplyDialog from './AskReplyDialog.jsx';
import { useAskSent } from './useAskActions.js';
import { boardTotals, pendingOverview, projectCard, ungroupedItems } from './board-data.js';
import { BoardLayerError, BoardOffline } from './BoardReadProblem.jsx';
import { pendingRecipients, readBoardRecipients, useBoardRead } from './board-read-store.js';
import { useBoardPageReads, useProjectCreateAccess } from './board-page-reads.js';
import ProjectDropZone from './ProjectDropZone.jsx';
import ProjectCreateDialog from './ProjectCreateDialog.jsx';
import ProjectEditDialog from './ProjectEditDialog.jsx';
import ProjectArchiveDialog from './ProjectArchiveDialog.jsx';
import BoardUngrouped from './BoardUngrouped.jsx';
import './project-management.css';

function threadLayer({ detail, chat, thread }) {
  const actions = detail.kind === 'main' && !threadFinished(detail) && !detail.archived ? <BoardThreadActions thread={detail} {...chat} /> : null;
  return detail.kind === 'main' && threadDiscussing(detail) && !detail.archived
    ? <BoardIdea thread={detail} api={chat.api} actions={actions} />
    : <BoardThread key={detail.name} detail={detail} {...thread} actions={actions} />;
}

// route: { layer: 'active' } | { layer: 'queued' } | { layer: 'projects' } | { layer: 'map', project } | { layer: 'thread', name } | { layer: 'pending' } | { layer: 'settings' } | { layer: 'ungrouped' } | { layer: 'private' } | { layer: 'watches' }
export default function BoardPage({
  api, active, route, onRoute, workspaces, agents, sideWindows, queued, sideWindowWorkspaces,
  refreshSideWindows, onOpenWindow, onNotice, onShowWorkspace, orders, bridge, isLocal, avatars, sideDirectory, fileContext, onOpenFile,
}) {
  const [replyTo, setReplyTo] = useState(null), replySubmit = useSubmitEach();
  const [refreshKey, setRefreshKey] = useState(0);
  const [projectDialog, setProjectDialog] = useState(null);
  const layer = route?.layer || 'projects';
  const crumbProject = layer === 'map' ? route.project : null;
  const { state, thread: threadState, discovery } = useBoardPageReads(api, route, refreshKey);
  const recipients = useBoardRead(pendingRecipients, [api, layer], readBoardRecipients(api, ['pending', 'thread', 'private', 'watches'].includes(layer)));
  const writable = discovery.mode === 'local';
  const projectCreate = useProjectCreateAccess(api, discovery.mode, refreshKey);
  const refreshProjects = () => setRefreshKey(value => value + 1);
  const { undelivered, onReply, onSent } = useAskSent(setReplyTo, refreshProjects);
  const closeProjectDialog = () => setProjectDialog(null);
  const projectSaved = () => { closeProjectDialog(); refreshProjects(); };

  const names = recipients.state === 'ok' ? recipients.list : null;
  const pendingCount = state.asks.state === 'ok' ? state.asks.items.length : null;
  const tabs = [
    ['projects', '项目'],
    ['private', '私有线'],
    ['watches', '盯梢'],
    ['settings', '设置'],
  ];

  // 渲染级绑定——detail 属于哪条线才显示哪条；换了线连一帧旧详情都不出
  const shownDetail = threadState.detail && threadState.detail.name === route?.name ? threadState.detail : null;
  const threadProject = shownDetail?.project;
  const projectNameOf = (id) => state.projects.find(p => p.id === id)?.name || id;

  const crumbs = ['项目'];
  if (layer === 'map') crumbs.push(projectNameOf(crumbProject));
  if (layer === 'thread') {
    if (threadProject) crumbs.push(projectNameOf(threadProject));
    crumbs.push(route.name);
  }
  if (layer === 'settings') crumbs.push('设置');
  if (layer === 'private') crumbs.push('私有线');
  if (layer === 'watches') crumbs.push('盯梢');
  if (layer === 'ungrouped') crumbs.push('未分组');
  if (layer === 'active') crumbs.push('施工中的线');
  if (layer === 'queued') crumbs.push('排队中的窗');
  if (layer === 'pending') crumbs.push('待拍板');
  const ungrouped = state.registryMode === 'local' || state.registryMode === 'readonly'
    ? ungroupedItems(state.projects, state.counts, state.blankThreads, orders) : null;
  const totals = boardTotals(state.projects, state.counts);

  return <ProjectDropZone api={api} active={active} isLocal={isLocal} bridge={bridge} canCreate={writable || projectCreate} canManage={writable} showControls={layer === 'projects'} onAdd={initial => setProjectDialog({ kind: 'create', initial })} onNotice={onNotice}>
    <div className="board-page">
    <div className="board-top">
      <strong>项目与线程</strong>
      <nav className="board-nav private-watch-nav">
        {tabs.map(([key, label]) => (
          <Button variant="ghost" size="compact" key={key} className={layer === key ? 'active' : ''} onClick={() => onRoute({ layer: key })}>{label}</Button>
        ))}
      </nav>
      <span className="board-top-note">项目状态</span>
    </div>
    <div className="board-crumbs">
      {crumbs.map((part, index) => (
        <React.Fragment key={index}>
          {index > 0 && <span className="crumb-sep">›</span>}
          {index === 0
            ? <Button variant="link" size="compact" className="crumb-link" onClick={() => onRoute({ layer: 'projects' })}>{part}</Button>
            : index === 1 && layer === 'thread' && threadProject
              ? <Button variant="link" size="compact" className="crumb-link" onClick={() => onRoute({ layer: 'map', project: threadProject })}>{part}</Button>
              : <span>{part}</span>}
        </React.Fragment>
      ))}
    </div>
    <div className="board-body">
      {layer === 'settings'
        ? <BoardSettings discovery={discovery} />
        : layer === 'private'
        ? <BoardPrivate api={api} recipients={names} />
        : layer === 'watches'
        ? <BoardWatches api={api} recipients={names} />
        : layer === 'queued'
        ? <BoardQueuedWindows queued={queued} workspaces={workspaces} onOpenThread={name => onRoute({ layer: 'thread', name })} />
        : state.offline && layer !== 'thread'
        ? <BoardOffline />
        : state.error
          ? <BoardLayerError message={state.error} />
          : layer === 'active'
          ? (state.loading ? <LoadingState>正在读取施工中的线…</LoadingState> : <BoardActiveLines api={api} total={totals.active} projects={state.projects} onOpenThread={name => onRoute({ layer: 'thread', name })} />)
          : layer === 'ungrouped'
          ? (ungrouped ? <BoardUngrouped api={api} items={ungrouped} onOpenThread={name => onRoute({ layer: 'thread', name })} /> : <LoadingState>正在读取未分组…</LoadingState>)
          : layer === 'pending'
          ? (state.loading || state.asks.state === 'loading'
              ? <LoadingState>正在读取待拍板…</LoadingState>
              : state.asks.state === 'failed'
                ? <div className="board-state"><ErrorState as="section"><h2>待拍板读不到</h2><p>这一层暂时读不到，等下自动再读。</p></ErrorState></div>
                : <BoardPending
                    items={pendingOverview(state.asks.items, state.projects)}
                    recipients={names}
                    sideWindows={sideWindows}
                    sideDirectory={sideDirectory}
                    undelivered={undelivered}
                    api={api}
                    submit={replySubmit}
                    onSent={onSent}
                    onConflict={refreshProjects}
                    onOpenThread={name => onRoute({ layer: 'thread', name })}
                    onReply={onReply}
                  />)
          : layer === 'map'
            ? <BoardMap
                project={state.projects.find(p => p.id === crumbProject) || { id: crumbProject, name: crumbProject }}
                api={api}
                onOpenThread={name => onRoute({ layer: 'thread', name })}
              />
            : layer === 'thread'
              ? (threadState.state === 'offline'
                  ? <BoardOffline />
                  : threadState.state === 'error'
                      ? <div className="board-state"><ErrorState as="section"><h2>这条线读不到</h2><p>{threadState.message}</p></ErrorState></div>
                      : threadState.state === 'loading' || !shownDetail
                          ? <LoadingState>正在读取主线…</LoadingState>
                          : threadLayer({
                              detail: shownDetail,
                              chat: { api, workspaces, agents, sideWindows, sideWindowWorkspaces, refreshSideWindows, onOpenWindow, onNotice, onShowWorkspace },
                              thread: { api, projectName: projectNameOf(shownDetail.project), recipients: names, undelivered, submit: replySubmit, onSent, onConflict: refreshProjects, onReply, onOpenMap: () => onRoute({ layer: 'map', project: shownDetail.project }), fileContext, onOpenFile, sideWindows, sideDirectory, avatars },
                            }))
              : (state.loading
                  ? <LoadingState>正在读取项目、地图和线…</LoadingState>
                  : BoardProjects({
                      cards: state.projects.filter(project => !project.archived).map(project => projectCard(project, state.counts, state.maps[project.id], state.asks.state === 'ok' ? state.asks.items : state.asks.state)),
                      totals, onRoute,
                      discovery, workspaces, api, ungrouped,
                      archived: state.projects.filter(project => project.archived),
                      onRefresh: refreshProjects,
                      onAdd: initial => setProjectDialog({ kind: 'create', initial }),
                      onEdit: (project, field) => setProjectDialog({ kind: 'edit', project, field }),
                      onArchive: project => setProjectDialog({ kind: 'archive', project }),
                      onOpenUngrouped: () => onRoute({ layer: 'ungrouped' }),
                      pendingCount,
                      pendingState: state.asks.state,
                      queued,
                      onOpenProject: id => onRoute({ layer: 'map', project: id }),
                    }))}
    </div>
    {(writable || projectCreate) && projectDialog?.kind === 'create' && <ProjectCreateDialog api={api} initial={projectDialog.initial} projects={state.projects} homeDir={discovery.homeDir} onClose={closeProjectDialog} onCreated={project => { projectSaved(); onNotice(`「${project.name}」建好了，文档文件夹：${project.folder}`); }} />}
    {writable && projectDialog?.kind === 'edit' && <ProjectEditDialog api={api} project={projectDialog.project} field={projectDialog.field} projects={state.projects} onClose={closeProjectDialog} onSaved={projectSaved} />}
    {writable && projectDialog?.kind === 'archive' && <ProjectArchiveDialog api={api} project={projectDialog.project} onClose={closeProjectDialog} onSaved={projectSaved} />}
    {replyTo && <AskReplyDialog
      api={api}
      sideWindows={sideWindows}
      ask={replyTo.ask}
      initialText={replyTo.initialText}
      submit={replySubmit}
      projectName={replyTo.ask.projectName || projectNameOf(replyTo.ask.project)}
      onClose={() => setReplyTo(null)}
      onConflict={refreshProjects}
      onSent={onSent}
    />}
    </div>
  </ProjectDropZone>;
}
