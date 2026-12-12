import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import BoardPage from '../src/board/BoardPage.jsx';
import '../src/terminal-board.css';
import InspectorThreads from '../src/board/InspectorThreads.jsx';
import ProjectEditDialog from '../src/board/ProjectEditDialog.jsx';
import HomeGroupMessage from '../src/HomeGroupMessage.jsx';
import GroupInterjectionDialog from '../src/GroupInterjectionDialog.jsx';
import MeetingRoom from '../src/MeetingRoom.jsx';
import { MobileMeetingRoom } from '../mobile/MobileGroups.jsx';
import GroupConversation from '../src/GroupConversation.jsx';
import MobileBoard from '../mobile/MobileBoard.jsx';
import MobileAskReply from '../mobile/MobileAskReply.jsx';
import { createAskReplyDraft } from '../src/board/useAskReply.js';
import { useSubmitEach } from '../src/useSubmit.js';
import { api, noop, projects, asks, detail, longDiscussion, agents, workspaces, caps, queued, sideWindows, bridge, meeting } from './board-frame-fixture.mjs';
const boardKept = { tops: new WeakMap(), maps: new WeakMap() };
const query = new URLSearchParams(location.search), kind = query.get('case'), mobile = query.get('platform') === 'mobile';
function Gallery() {
  const longLog = ['thread-long-log', 'detail-long-log'].includes(kind);
  const [route, setRoute] = useState({ layer: ['thread', 'discussion-error', 'queue', 'forward', 'thread-long-log'].includes(kind) ? 'thread' : kind === 'idea' ? 'thread' : ['empty', 'error'].includes(kind) ? 'pending' : ['scan', 'projects', 'prefix'].includes(kind) ? 'projects' : kind === 'watch-narrow' ? 'watches' : kind, name: kind === 'idea' || longLog ? longDiscussion.name : detail.name });
  const [tab, setTab] = useState(kind === 'lines' ? 'threads' : 'pending'), [draft, setDraft] = useState(createAskReplyDraft);
  const replySubmit = useSubmitEach();
  let content;
  if (kind === 'system') content = <div className="home-group"><div className="home-messages"><HomeGroupMessage message={{ id: 'system', system: true, time: '2026-11-06T10:00:00Z', content: '样张系统消息：工作区状态已同步。\n这段展开全文是说明，不是第二张卡片。', attachments: [] }} sideWindows={[]} connected /></div></div>;
  else if (kind === 'interjection') content = <GroupInterjectionDialog api={api} group="app" name="工单群" agents={agents} profile={{ name: '你' }} />;
  else if (kind === 'meeting') { const Room = mobile ? MobileMeetingRoom : MeetingRoom; content = <Room meeting={meeting} roster={agents} avatars={{}} profile={{ name: '你' }} client={{ deviceId: 'sample' }} onOpenFile={noop} />; }
  else if (kind === 'orders') content = <div className="mobile-messages"><GroupConversation messages={[{ id: 'order', date: '2026-11-06T10:00:00Z', orderCard: { id: 'SAMPLE-001', title: '合成样张：清理多余外框', assignee: '前端鼠', status: 'in_progress', comment: '输入、弹窗和焦点仍然保留。' } }]} /></div>;
  else if (mobile && kind === 'reply') content = <MobileAskReply api={api} ask={asks[0]} active draft={draft} setDraft={setDraft} submit={replySubmit} onBack={noop} onSent={noop} onConflict={noop} />;
  else if (mobile) content = <MobileBoard api={api} kept={boardKept} crew={{ workspaces, agents, sideWindows, sideWindowQueued: queued, refreshSideWindows: noop }} active tab={tab} onTab={setTab} top={kind === 'detail' ? { kind: 'thread', name: detail.name } : kind === 'detail-long-log' ? { kind: 'thread', name: longDiscussion.name } : null} revision={0} undelivered={{}} submit={replySubmit} onSent={noop} onConflict={noop} onOpenThread={noop} onReply={noop} />;
  else if (kind.startsWith('inspector')) content = <aside style={{ width: 360, height: '100%' }}><InspectorThreads api={api} agents={agents} workspaces={workspaces} sideWindows={sideWindows} avatars={{}} onOpenBoard={noop} /></aside>;
  else content = <div className="conversation-pane" style={{ width: kind === 'watch-narrow' ? 560 : '100%', height: '100%', minHeight: 0 }}><BoardPage api={api} active route={route} onRoute={setRoute} workspaces={workspaces} agents={agents} sideWindows={sideWindows} queued={queued} sideWindowWorkspaces={caps} refreshSideWindows={noop} onOpenWindow={noop} onNotice={noop} onShowWorkspace={noop} orders={[]} bridge={bridge} isLocal />{kind === 'prefix' && <ProjectEditDialog api={api} project={projects[0]} projects={projects} field="prefix" onClose={noop} onSaved={noop} />}</div>;
  return <main className={mobile ? 'mobile-shell' : ''} style={{ height: '100dvh', padding: mobile ? 0 : 24, display: 'flex', flexDirection: 'column', overflow: 'auto' }}>{content}</main>;
}
createRoot(document.getElementById('root')).render(<Gallery />);
