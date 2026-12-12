import React, { useEffect, useRef } from 'react';
import FileBrowser from '../src/FileBrowser.jsx';
import MobileBoard from './MobileBoard.jsx';
import MobileOrderDetail from './MobileOrderDetail.jsx';
import MobileAskReply from './MobileAskReply.jsx';
import useMobileBoardRead from './useMobileBoardRead.js';
import DevicePage from '../src/DevicePage.jsx';
import MobileSettings from './MobileSettings.jsx';
import MobileAgentControls from './MobileAgentControls.jsx';
import MobileGuides from './MobileGuides.jsx';
import MobileKeptPage from './MobileKeptPage.jsx';

export const dashboardPages = { files: '文件 · 只读', device: '设备·状态', logs: '日志', usage: '用量', work: '看板', settings: '手机设置', guide: '用户指南' };

export default function MobileDashboard({ view, onSelect, client, crew, connected, unreachable, onRetry, onHistory, onNewSession, active, scrollTops, boardKept, boardTop, boardAsk, boardOrder, onOpenOrder, boardTab, onBoardTab, boardData, onOpenThread, onOpenMap, onOpenWindow, onShowWorkspace, onReply, onDraftChange, replySubmit, onBack, onSent, onConflict, devices }) {
  const replySeed = useRef(null);
  useEffect(() => {
    const initial = replySeed.current;
    if (!active || view !== 'work' || boardOrder || !boardAsk || initial?.ask !== boardAsk) return;
    replySeed.current = null;
    if (initial.text) onDraftChange(boardAsk.id, current => current.text ? current : { ...current, text: initial.text });
  }, [active, view, boardOrder, boardAsk]);
  const asks = useMobileBoardRead({ api: client.api, path: '/api/asks', kind: 'asks', active: active && view === 'home', revision: 0, poll: true });
  const countText = asks.state === 'ok' ? (asks.data.length ? `${asks.data.length} 件等你拍` : '没有等你拍的') : asks.state === 'loading' ? '正在读取…' : asks.state === 'offline' ? '家里连不上' : '待拍板读不到';
  if (view === 'files') return <FileBrowser readOnly deviceId={client.deviceId} files={client.fileService} projects={client.projectService} revision={crew.projectRevision} connected={connected} projectsReady={crew.projectsReady} devices={[client.device()]} />;
  if (view === 'work' && boardOrder) return <MobileOrderDetail key={boardOrder} api={client.api} id={boardOrder} active={active} connected={connected} revision={boardData.revision} workspaces={crew.workspaces} providers={crew.providers} agents={crew.agents} />;
  if (view === 'work' && boardAsk) return <MobileAskReply key={boardAsk.id} api={client.api} active={active} ask={boardAsk} sides={crew.sideWindows} draft={boardData.drafts.get(boardAsk.id)} setDraft={update => onDraftChange(boardAsk.id, update)} submit={replySubmit} onBack={onBack} onSent={onSent} onConflict={onConflict} />;
  if (view === 'work') return <MobileBoard api={client.api} crew={crew} connected={connected} onOpenOrder={onOpenOrder} active={active} kept={boardKept} top={boardTop} tab={boardTab} onTab={onBoardTab} revision={boardData.revision} undelivered={boardData.undelivered} onOpenThread={onOpenThread} onOpenMap={onOpenMap} onOpenWindow={onOpenWindow} onShowWorkspace={onShowWorkspace} submit={replySubmit} onSent={onSent} onConflict={onConflict} onReply={(ask, initialText) => { replySeed.current = { ask, text: initialText }; onReply(ask); }} />;
  if (['device', 'logs', 'usage'].includes(view)) {
    const page = <DevicePage key={view} mobileView={view} mobileConnection={{ connected, unreachable }} client={client} agents={crew.agents} sideWindows={crew.sideWindows} workspaces={crew.workspaces} rooms={crew.rooms} active abort={crew.abort} setNotice={crew.setNotice} onRetryDevice={onRetry} onSelect={onSelect} renderMobileControls={props => <MobileAgentControls key={props.id} {...props} client={client} connected={connected} onSave={crew.saveSettings} onHistory={onHistory} onNewSession={onNewSession} />} />;
    return view === 'device' ? <MobileKeptPage tops={scrollTops} id={`device:${client.deviceId}`} under={!active} className="mobile-device-kept">{page}</MobileKeptPage> : page;
  }
  if (view === 'guide') return <MobileGuides />;
  if (view === 'settings') return <MobileSettings client={client} connected={connected} unreachable={unreachable} profile={crew.profile} devices={devices} onSaveName={crew.saveProfileName} onSaveAvatar={crew.saveProfileAvatar} crew={crew} />;
  return <section className="mobile-dashboard mobile-page" aria-label="Dashboard"><div className="mobile-dashboard-links">{Object.entries(dashboardPages).map(([id, label]) => <button key={id} onClick={() => onSelect(id)}>{label}{id === 'work' && <small className="mobile-board-count">{countText}</small>}</button>)}</div></section>;
}
