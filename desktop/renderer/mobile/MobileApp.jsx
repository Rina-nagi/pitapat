import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { subscribeMobileViewport } from './mobileViewport.js';
import { createDeviceClient } from '../src/deviceClient.js';
import useCrew from '../src/useCrew.js';
import useHomeGroup from '../src/useHomeGroup.js';
import useGroupNames from '../src/useGroupNames.js';
import useMeetingRooms, { useMeetingRoster } from '../src/useMeetingRooms.js';
import MobileGroups, { MobileCrewGroup, MobileHomeGroup, MobileMeetingRoom } from './MobileGroups.jsx';
import MobileCrewHeader from './MobileCrewHeader.jsx';
import { ConversationOccluded, Status } from '../src/Conversation.jsx';
import Icon from '../src/Icon.jsx';
import MobileIconButton from '../src/MobileIconButton.jsx';
import Button from '../src/Button.jsx';
import SegmentedControl from '../src/SegmentedControl.jsx';
import TodoPanel from '../src/TodoPanel.jsx';
import TerminalBoard from '../src/TerminalBoard.jsx';
import ApprovalCard from '../src/ApprovalCard.jsx';
import WindowSettings from '../src/WindowSettings.jsx';
import MobileWorkspaceSettings from './MobileWorkspaceSettings.jsx';
import WorkspaceSettingsLink from './WorkspaceSettingsLink.jsx';
import useWorkspaceSettingsLayer from './useWorkspaceSettingsLayer.js';
import useMobileBoardLayer, { boardHeading } from './useMobileBoardLayer.js';
import useDeviceUnreachable from './useDeviceUnreachable.js';
import usePrivateDrafts, { appendAttachmentFiles, useDraftRestore } from '../src/usePrivateDrafts.js';
import { browserApprovalTitle } from '../src/BrowserPanel.jsx';
import MobileHistory from './MobileHistory.jsx';
import MobileKeptPage from './MobileKeptPage.jsx';
import MobileWindows from './MobileWindows.jsx';
import MobileProjects from './MobileProjects.jsx';
import MobileDashboard, { dashboardPages } from './MobileDashboard.jsx';
import { useSubmitEach } from '../src/useSubmit.js';
import useGroupDraft from './useGroupDraft.js';
import useMobileSearch from './useMobileSearch.js';
import useMobileJump, { placeOf } from './useMobileJump.js';
import useWindowFind from './useWindowFind.js';
import MobileSearch from './MobileSearch.jsx';
import { FindHead } from './MobileWindowFind.jsx';
import MobileConversation, { openMobileChatLink } from './MobileConversation.jsx';
import MobileWelcome from './MobileWelcome.jsx';
import MobileFilePage from './MobileFilePage.jsx';
import useMobileFiles from './useMobileFiles.js';
import useMobileNotifications from './useMobileNotifications.js';
import useMobileHistory from './mobileHistory.js';
import useEdgeSwipe from './edgeSwipe.js';
import MobileSheetDrag from './MobileSheetDrag.jsx';
import { layerStack, closeView } from './navLayers.js';
import useNavTransition from './navTransition.js';
import { statusText, turnRunning, windowStatus } from '../src/windowStatus.js';
import messageTimeline from '../src/messageTimeline.js';
import MobilePrivateHeader from './MobilePrivateHeader.jsx';
import useMobileDevices from './useMobileDevices.js';
import MobileDeviceState from './MobileDeviceState.jsx';
import { phoneWindowGroups } from './phoneWindowGroups.js';
import MobilePhoneOffer from './MobilePhoneOffer.jsx';
import MobileHomeHeader from './MobileHomeHeader.jsx';
import MobileWindowMenu from './MobileWindowMenu.jsx';
import MobileCallLayer, { MobileCallDock } from './MobileCallLayer.jsx';
import MobileDevicePicker from './MobileDevicePicker.jsx';
import Tooltip from '../src/Tooltip.jsx';
import { windowWorkspace } from '../src/sideWindows.js';

const emptyCrew = { agents: {}, agentsReady: false, rooms: {}, workspaces: [], avatars: {}, transport: 'offline', projectsReady: false, projectRevision: 0 };

const phoneDraftKey = (device, id) => JSON.stringify([device, id]);

function ConnectedApp({ source, pairingNotice }) {
  const [homeClient] = useState(() => createDeviceClient(source, 'home'));
  useEffect(() => () => homeClient.dispose(), [homeClient]);
  const network = useMobileDevices(source, homeClient);
  const [requestedDevice, setDevice] = useState('home');
  const deviceId = network.devices.some(device => device.id === requestedDevice) ? requestedDevice : 'home';
  const client = network.clients.get(deviceId);
  const [windowSelection, setSelected] = useState(null), [page, setPage] = useState('小机');
  const selected = requestedDevice === deviceId ? windowSelection : null;
  const files = useMobileFiles(deviceId);
  const draftKey = phoneDraftKey(deviceId, selected);
  const messageSubmit = useSubmitEach(), historySubmit = useSubmitEach();
  const { drafts, attachmentDrafts, setDraft, clearDraft, addFiles: addDraftFiles, removeAttachment, take, restore } = usePrivateDrafts(), restoreOn = useCallback((device, items) => restore(items, id => phoneDraftKey(device, id)), [restore]);
  const [dashboardView, setDashboardView] = useState(null);
  const board = useMobileBoardLayer(dashboardView), replySubmit = useSubmitEach();
  const [notificationNotice, setNotificationNotice] = useState('');
  const [groupView, setGroupView] = useState(null);
  const [windowTab, setWindowTab] = useState('对话'), [settingsOpen, setSettingsOpen] = useState(false);
  const [confirmNew, setConfirmNew] = useState(false);
  const selectedRef = useRef(draftKey); selectedRef.current = draftKey;
  const choose = id => { setNotificationNotice(''); setSelected(id); setWindowTab('对话'); setSettingsOpen(false); setConfirmNew(false); };
  const shell = useRef(null);
  const homeCrew = useCrew(homeClient, deviceId === 'home' ? selected : null);
  const workspaceLayer = useWorkspaceSettingsLayer({ network, homeCrew });
  useDraftRestore(homeCrew, items => restoreOn(homeClient.deviceId, items));
  const crew = deviceId === 'home' ? homeCrew : network.states[deviceId] || emptyCrew;
  const homeConnected = network.devices.find(device => device.id === 'home')?.state === 'ready' && homeCrew.transport === 'ready' && homeCrew.projectsReady;
  const groupDraft = useGroupDraft(homeCrew, homeConnected), search = useMobileSearch(source, network);
  const windowGroups = phoneWindowGroups(network.devices, homeCrew, network.states);
  const homeState = useHomeGroup(homeClient, groupView === 'home', homeCrew.transport === 'ready', homeCrew.sideDirectory);
  const groupNames = useGroupNames(homeClient, homeCrew.transport === 'ready', page === '群' ? groupView || 'list' : null);
  const homeGroup = { ...homeState, name: groupNames.names?.home ?? homeState.name };
  const appGroupName = groupNames.names?.app ?? '工单群';
  const meetingId = groupView?.startsWith('meeting:') ? groupView.slice(8) : null;
  const meetings = useMeetingRooms(homeClient, meetingId, homeCrew.projectsReady, homeCrew.meetingUpdates, true);
  const roster = useMeetingRoster(homeCrew, meetings);
  const addFiles = (id, incoming) => {
    if (id !== null) return addDraftFiles(phoneDraftKey(deviceId, id), incoming, crew.attachmentLimits);
    const { files, ...added } = appendAttachmentFiles(groupDraft.filesRef.current, incoming, homeCrew.attachmentLimits);
    groupDraft.setFiles(() => files);
    return added;
  };
  const room = crew.rooms[selected], agent = crew.agents[selected];
  const connected = network.devices.find(device => device.id === deviceId)?.state === 'ready' && crew.transport === 'ready' && crew.projectsReady && (!selected || (crew.approvalStream === selected && room?.disconnected === false));
  const fileConnected = network.devices.find(device => device.id === deviceId)?.state === 'ready' && crew.transport === 'ready' && crew.projectsReady;
  const groupFileContext = { deviceId: 'home' };
  const attachmentFiles = client.device?.()?.capabilities?.includes('attachment-files') === true;
  const privateAttachmentLocation = attachmentFiles ? `upload:${selected}` : undefined;
  const groupAttachmentLocation = homeClient.device?.()?.capabilities?.includes('attachment-files') ? 'upload:group' : undefined;
  const { unreachable, retry } = useDeviceUnreachable({ connected, deviceId, source });
  const find = useWindowFind(client, selected, hit => jump.jumpTo(hit));
  const chooseDevice = id => { choose(null); files.hide(); setDevice(id); };
  useEffect(() => { if (requestedDevice !== deviceId) { choose(null); setDevice('home'); files.hide(); } }, [requestedDevice, deviceId]);
  const send = async () => {
    const text = drafts[draftKey] || '', files = attachmentDrafts[draftKey] || [];
    if (!connected || (!text.trim() && !files.length)) return false;
    const { value } = await messageSubmit.run(draftKey, () => crew.send(selected, text, files), { onSuccess: sent => { if (sent) take(draftKey, text, files); } });
    return value ?? false;
  };
  const sendCommand = async text => {
    if (!connected || !text.trim()) return { ok: false };
    const { value, error } = await messageSubmit.run(draftKey, () => crew.sendCommand(selected, text), {
      onSuccess: result => { if (result.ok) clearDraft(draftKey, text); },
    });
    return value ?? { ok: false, error: error?.message };
  };
  const changeSession = (localSessionId, how) => historySubmit.run(draftKey, () => crew.changeSession(selected, localSessionId, how), {
    onSuccess: changed => { if (changed && selectedRef.current === draftKey) { setWindowTab('对话'); setConfirmNew(false); } },
  });
  const onChange = text => setDraft(draftKey, text);
  const onRemoveAttachment = id => removeAttachment(draftKey, id);
  const name = agent?.displayName || selected;
  const openHistory = (id, newSession = false) => {
    if (!connected || !crew.agents[id] || crew.agents[id].residence) return;
    choose(id); setGroupView(null); setDashboardView('device'); setWindowTab('记录'); setConfirmNew(newSession);
  };
  useEffect(() => { if (selected && windowTab === '记录' && connected && !crew.agents[selected]?.residence) crew.loadSessions(selected); }, [deviceId, selected, windowTab, connected]);
  const openStatus = () => { choose(null); setGroupView(null); setDashboardView('device'); };
  const backToWindowList = () => { choose(null); setDashboardView(null); setPage('小机'); };

  // —— ⑧b：层、返回一层、历史、边缘右滑、转场（逻辑在 navLayers/mobileHistory/edgeSwipe/pageTransition/navTransition，这里只接线）——
  const view = { searchOpen: search.open, findOpen: find.open, selected, groupView, dashboardView, ...board.view, filesVisible: files.visible, settingsOpen, workspaceSettings: workspaceLayer.target };
  const stack = layerStack(view), depth = stack.length;
  const baseView = { searchOpen: search.open, findOpen: find.open, selected, deviceId, groupView, dashboardView, ...board.view, page };
  const baseLayers = stack.filter(layer => layer !== 'files' && layer !== 'settings' && layer !== 'workspace-settings');
  const baseTop = baseLayers[baseLayers.length - 1];
  const baseKey = `${search.open}|${deviceId}|${selected ?? ''}|${groupView ?? ''}|${dashboardView ?? ''}|${dashboardView === 'work' ? JSON.stringify(board.view.boardPath) : ''}|${dashboardView === 'work' ? board.view.boardAsk?.id ?? '' : ''}|${dashboardView === 'work' ? board.view.boardOrder ?? '' : ''}`;   // 底栏页签互切不算层：page 不进转场键
  const applyBack = top => {   // 「关掉那一层」的真动作（转场里画底页用的 closeView 是它的视图版，两边一致由单测守着）
    if (top === 'window') choose(null);
    else if (top === 'group') setGroupView(null);
    else if (top.startsWith('board-')) { if (closeView(baseView, top).dashboardView === null) setDashboardView(null); else board.close(top); }
    else if (top === 'dash-sub') { chooseDevice('home'); setDashboardView('home'); }
    else if (top === 'dash') setDashboardView(null);
    else if (top === 'files') files.hide();
    else if (top === 'settings') setSettingsOpen(false);
    else if (top === 'workspace-settings') workspaceLayer.back(keep);
    else if (top === 'find') find.close();
    else if (top === 'search') search.close();
  };
  const nav = useNavTransition({ shellRef: shell, stack, baseKey, baseView, applyBack, hideFiles: files.hide });
  const { transition, filesLeaving, pageEl, backOne, guard } = nav;
  const boardOpen = board.guarded(guard);
  const { goBack, keep } = useMobileHistory({ depth, pendingRef: nav.pendingRef, onBack: backOne });
  useEdgeSwipe(shell, { canBack: nav.canBack, onMove: nav.followFinger, onCommit: dx => { nav.swipeBaton(dx); goBack(); }, onCancel: nav.snapBack });
  const enterWindow = guard((id, targetDevice) => { setDevice(targetDevice); choose(id); });
  const enterGroup = guard(value => { chooseDevice('home'); setGroupView(value); });
  const jump = useMobileJump({ here: placeOf(baseView), crewOf: id => id === 'home' ? homeCrew : network.states[id], enterWindow, enterGroup });
  useMobileNotifications({ homeCrew, crew, selected, archived: jump.jump?.archived === true, homeConnected, choose, setNotice: setNotificationNotice, api: homeClient.api,
    navigate: target => { setDevice('home'); setPage('小机'); setGroupView(null); setDashboardView(target ? 'work' : null); board.land(target, boardOpen.openReply); files.hide(); setSettingsOpen(false); workspaceLayer.close(); } });
  const enterDash = guard(value => { if (value === 'home' || value === 'work' || value === 'settings') chooseDevice('home'); setDashboardView(value); });
  const openFiles = guard(request => { if (network.clients.has(request.deviceId)) { setDevice(request.deviceId); files.open(request); } });
  const openSettings = guard(() => setSettingsOpen(true)), enterHistory = guard(openHistory), openWorkspaceSettings = guard(workspaceLayer.open),
    openBoardFromProject = guard(entry => { chooseDevice('home'); setDashboardView('work'); board.openFromProject(entry); });
  // 每一层画一遍（转场瞬间新旧两页并存：底下那份是上一层的真组件临时多挂一份，240ms 后随转场结束卸载，组件自己的 effect 清理照旧走；指针不落）
  const renderView = (v, under = false) => {
    const { searchOpen, findOpen, selected, groupView, dashboardView, page, boardPath, boardAsk, boardOrder, boardData, boardTab, boardKept } = v;
    if (searchOpen && !selected && !groupView && !dashboardView) return <MobileSearch search={search.search} state={search.state} memory={search.memory} devices={network.devices} groups={windowGroups} homeCrew={homeCrew} states={network.states} groupName={appGroupName} meetings={meetings.meetings} under={under} onCancel={goBack} onRetry={search.retry} onOpenHit={jump.openHit} onOpenWindow={entry => jump.openWindow(entry.id, entry.deviceId)} />;
    const heading = dashboardView === 'work' ? boardHeading(v) : {};
    const client = network.clients.get(v.deviceId) || homeClient;
    const crew = v.deviceId === 'home' ? homeCrew : network.states[v.deviceId] || emptyCrew;
    const connected = network.devices.find(device => device.id === v.deviceId)?.state === 'ready' && crew.transport === 'ready' && crew.projectsReady && (!selected || (crew.approvalStream === selected && crew.rooms[selected]?.disconnected === false));
    const draftKey = phoneDraftKey(v.deviceId, selected);
    const isMeeting = groupView?.startsWith('meeting:');
    const meetingHeading = <><div className="mobile-heading"><strong>会议室</strong></div><MobileIconButton label="返回群列表" onClick={goBack}><Icon name="back" size={18} /></MobileIconButton></>;
    const meetingPane = <MobileMeetingRoom key={groupView} jump={under ? null : jump.jump} onLeaveJump={jump.leave} meeting={meetings} roster={roster} avatars={homeCrew.avatars} profile={homeCrew.profile} client={homeClient} fileContext={groupFileContext} onOpenFile={openFiles} onOpenLink={openMobileChatLink} />;
    const room = crew.rooms[selected], agent = crew.agents[selected];
    const selectedWorkspace = windowWorkspace(crew.workspaces, crew.sideWindows, selected);
    const fileContext = agent && selectedWorkspace ? { deviceId: client.deviceId, workspaceId: selectedWorkspace.id, workspaceRoot: selectedWorkspace.workDir, workDir: agent.workDir } : undefined;
    const name = agent?.displayName || selected;
    const state = windowStatus(agent, room, connected);
    const running = turnRunning(room?.state || agent?.state);
    const approvals = Object.values(room?.approvals || {}).filter(request => (request.tool || request.title) && !request.decision);
    return <>
    {selected && findOpen ? <FindHead find={find} under={under} onCancel={goBack} /> : <header className={selected ? 'mobile-header mobile-private-header' : 'mobile-header'}>{selected ? <>
      <MobilePrivateHeader key={client.key('header', selected)} selected={selected} agent={agent} avatar={crew.avatars[selected]} sideWindows={crew.sideWindows} state={state} disabled={crew.transport !== 'ready'} onSaveName={crew.saveName ? value => crew.saveName(selected, value) : undefined} statusButton={jump.jump?.archived ? <span className="mobile-search-badge">已归档</span> : <Tooltip text="查看小机状态"><button className="mobile-status-link" aria-label="查看小机状态" onClick={openStatus}><Status status={state} /><span>{statusText(state)}</span></button></Tooltip>} />
      <div className="mobile-header-actions">
      <TodoPanel key={selected} todo={room?.todo} disconnected={room?.disconnected} containerRef={shell} triggerLabel="待办" iconOnly closeLabel="关闭" />
      <MobileWindowMenu caller={agent ? { client, deviceId: v.deviceId, agentId: selected, name, agent } : null} onFind={windowTab === '对话' && agent ? guard(find.show) : null} terminalOpen={windowTab === '终端看板'} onToggleTerminal={agent && !agent.residence ? () => setWindowTab(windowTab === '终端看板' ? '对话' : '终端看板') : null} onSettings={agent && !agent.residence ? openSettings : null} />
      <MobileIconButton label={dashboardView === 'device' ? '返回小机状态' : dashboardView === 'work' ? '返回看板' : '返回小机列表'} onClick={goBack}><Icon name="back" size={18} /></MobileIconButton></div>
    </> : isMeeting ? meetingHeading : groupView === 'crew' ? <MobileCrewHeader name={appGroupName} crew={homeCrew} connected={homeConnected} onBack={goBack} /> : groupView ? <><div className="mobile-heading"><strong>{homeGroup.name}</strong><small><Status status={homeGroup.connected ? 'idle' : 'offline'} />{homeGroup.connected ? '连着' : '没连上'}</small></div><MobileIconButton label="返回群列表" onClick={goBack}><Icon name="back" size={18} /></MobileIconButton></> : dashboardView ? <><MobileIconButton label={heading.back || (dashboardView === 'home' ? '返回列表' : '返回Dashboard')} onClick={goBack}><Icon name="back" size={18} /></MobileIconButton><div className="mobile-heading mobile-page-heading"><strong>{heading.title || (dashboardView === 'home' ? 'Dashboard' : dashboardPages[dashboardView])}</strong></div></> : <MobileHomeHeader profile={homeCrew.profile} onSearch={guard(search.show)} onDashboard={() => { setNotificationNotice(''); enterDash('home'); }} />}</header>}
    {!selected && ['device', 'logs', 'usage', 'files'].includes(dashboardView) && <MobileDevicePicker devices={network.devices} value={v.deviceId} onChange={guard(chooseDevice)} />}
    {!selected && !groupView && !dashboardView && <nav className="mobile-nav" aria-label="主导航"><SegmentedControl pill>{[['小机', 'space'], ['project', 'project'], ['群', 'group']].map(([id, label]) => <Button key={id} aria-pressed={page === id} onClick={() => { if (id !== page) setNotificationNotice(''); if (id === '群') chooseDevice('home'); setPage(id); }}>{label}</Button>)}</SegmentedControl></nav>}
    {selected ? <>
      {windowTab === '记录' && !agent?.residence ? <MobileHistory key={`${v.deviceId}:${selected}:${confirmNew}`} crew={crew} selected={selected} connected={connected} confirmNew={confirmNew} onChangeSession={changeSession} switching={historySubmit.isPending(draftKey)} /> : windowTab === '终端看板' && !agent?.residence ? <TerminalBoard key={client.key('window', selected)} mobile liveFeed={crew.liveFeed} name={name} workspace={selectedWorkspace?.displayName} agent={agent} room={room} messages={messageTimeline(room?.messages || [])} value={drafts[draftKey] || ''} onChange={onChange} onSend={send} onSendCommand={agent?.transport === 'local' && agent?.capabilities?.slashCommands === true ? sendCommand : undefined} onListCommands={() => crew.listCommands(selected)} onAbort={() => crew.abort(selected)} running={running} pending={messageSubmit.isPending(draftKey)} disabled={!connected} attachments={attachmentDrafts[draftKey] || []} onAddFiles={incoming => addFiles(selected, incoming).notice} onRemoveAttachment={onRemoveAttachment} fileContext={fileContext} onOpenFile={openFiles}>{approvals.map(request => <ApprovalCard key={client.key('approval', selected, request.requestId)} request={{ ...request, title: browserApprovalTitle(request, name) || request.title }} name={name} onAnswer={decision => crew.answerApproval(selected, request.requestId, decision)} disabled={crew.transport !== 'ready' || crew.approvalStream !== selected || room?.disconnected || !room?.approvalsReady} />)}</TerminalBoard>
      : <MobileConversation key={client.key('window', selected)} under={under} jump={under ? null : jump.jump} onLeaveJump={jump.leave} find={findOpen && !under ? find : null} crew={crew} client={client} selected={selected} connected={connected} draft={drafts[draftKey] || ''} onChange={onChange} pending={messageSubmit.isPending(draftKey)} onSend={send} attachments={attachmentDrafts[draftKey] || []} onAddFiles={incoming => addFiles(selected, incoming)} onRemoveAttachment={onRemoveAttachment} fileContext={fileContext} attachmentLocation={privateAttachmentLocation} onOpenFile={openFiles} />}
      </> : isMeeting ? meetingPane : groupView === 'crew' ? <MobileCrewGroup name={appGroupName} under={under} jump={under ? null : jump.jump} onLeaveJump={jump.leave} crew={homeCrew} client={homeClient} connected={homeConnected} draft={groupDraft.draft} onChange={groupDraft.setDraft} onSend={groupDraft.send} pending={groupDraft.pending} attachments={groupDraft.files} onAddFiles={incoming => addFiles(null, incoming)} onRemoveAttachment={id => groupDraft.setFiles(current => current.filter(file => file.id !== id))} fileContext={groupFileContext} attachmentLocation={groupAttachmentLocation} onOpenFile={openFiles} /> : groupView === 'home' ? <MobileHomeGroup under={under} group={homeGroup} sideWindows={homeCrew.sideWindows} client={homeClient} fileContext={groupFileContext} onOpenFile={openFiles} /> : dashboardView ? <MobileDashboard key={v.deviceId} view={dashboardView} active={!under} scrollTops={nav.scrollTops} boardKept={boardKept} boardTop={boardPath[boardPath.length - 1]} boardAsk={boardAsk} boardOrder={boardOrder} onOpenOrder={boardOpen.openOrder} boardTab={boardTab} onBoardTab={board.setTab} boardData={boardData} onOpenThread={boardOpen.openThread} onOpenMap={boardOpen.openMap} onOpenWindow={id => enterWindow(id, 'home')} onShowWorkspace={backToWindowList} onReply={boardOpen.openReply} onDraftChange={board.updateDraft} replySubmit={replySubmit} onBack={goBack} onSent={(ask, missed) => board.replySent(ask, missed) && goBack()} onConflict={board.refresh} onSelect={enterDash} client={client} crew={crew} devices={network.devices} connected={connected} unreachable={unreachable} onRetry={retry} onHistory={id => enterHistory(id)} onNewSession={id => enterHistory(id, true)} /> : page !== 'project' && <MobileKeptPage tops={nav.scrollTops} id={page} under={under}>{page === '小机' ? <MobileWindows crew={homeCrew} connected={homeConnected} groups={windowGroups} onSelect={enterWindow} onWorkspaceSettings={openWorkspaceSettings} /> : <MobileGroups name={appGroupName} nameError={groupNames.error} connected={homeConnected} meetingRequests={homeCrew.meetingRequests} homeGroup={homeGroup} meetings={meetings} onSelect={enterGroup} />}</MobileKeptPage>}
    {page === 'project' && !groupView && <MobileProjects client={homeClient} crew={homeCrew} shown={!selected && !dashboardView} active={!under} onOpenWindow={id => enterWindow(id, 'home')} onOpenBoard={openBoardFromProject} />}
    </>;
  };
  return <MobileCallLayer><main ref={shell} className={`mobile-shell${files.visible ? ' mobile-file-open' : ''}${filesLeaving ? ' files-leaving' : ''}`}>
    {network.devices.filter(device => device.id !== 'home').map(device => <MobileDeviceState key={device.id} client={network.clients.get(device.id)} selected={device.id === deviceId ? selected : null} onState={network.report} onRestoreDrafts={restoreOn} />)}
    {source.offers()[0] && <MobilePhoneOffer key={source.offers()[0].id} source={source} offer={source.offers()[0]} />}
    {page === '小机' && !selected && !groupView && !dashboardView && pairingNotice && <p className="mobile-pair-notice" role="status">{pairingNotice}</p>}
    {page === '小机' && !selected && !groupView && !dashboardView && notificationNotice && <p className="mobile-pair-notice" role="status">{notificationNotice}</p>}
    <div className="mobile-connection" role="status">{!connected && !jump.jump?.archived && <>{unreachable || client.device()?.detail ? <><p>连不上{client.device()?.name || '这台设备'}，{client.device()?.detail || '设备可能没开或者 Tailscale 没连上'}</p><button onClick={retry}>再试一次</button></> : <p>正在重新连上</p>}</>}</div>
    {connected && crew.notice && <div className="mobile-notice" role="status"><span>上一条提示：{crew.notice}</span><button className="close-button" aria-label="关闭提示" onClick={() => crew.setNotice('')}><Icon name="close" size={12} /></button></div>}
    <MobileCallDock />
    <div className="mnav-stage">
      {transition && <div className="mnav-page mnav-under" aria-hidden="true"><ConversationOccluded.Provider value>{renderView(transition.dir === 'in' ? transition.from : closeView(baseView, baseTop), true)}</ConversationOccluded.Provider></div>}
      <div ref={pageEl} className="mnav-page mnav-current"><ConversationOccluded.Provider value={files.visible}>{renderView(baseView)}</ConversationOccluded.Provider></div>
    </div>
    {files.visible && <MobileFilePage key={deviceId} tab={files.active} files={files.files} deviceName={client.device?.()?.name || '这台电脑'} client={client} connected={fileConnected} capabilities={client.device?.()?.capabilities || []} onBack={goBack} onSelect={files.select} onClose={files.close} onOpenFile={openFiles} onPersistable={files.markPersistable} onRetryDevice={retry} />}
{settingsOpen && agent && !agent.residence && <MobileSheetDrag><WindowSettings key={`settings:${deviceId}:${selected}`} mobile name={name} runner={agent.runner} transport={agent.transport} provider={agent.provider} capabilities={agent.capabilities} model={agent.model} launchReady={agent.launchReady} client={client} windowId={selected} permissions={agent.permissions} compactKind={agent.compactKind} lifetick={agent.lifetick} wakeMessage={agent.wakeMessage} idleShutdown={agent.idleShutdown} washRule={agent.washRule} autoWash={agent.autoWash} autoWashActive={agent.autoWashActive} autoCompact={agent.autoCompact} autoCompactAvailable={agent.autoCompactAvailable} context={room?.context} compactions={room?.compactions} quota={crew.quotas?.[room?.provider || agent.provider]} speed={room?.speed} disabled={!connected || !agent.launchReady} onSave={settings => crew.saveSettings(selected, settings)} onClose={goBack} workspaceLink={<WorkspaceSettingsLink workspace={windowWorkspace(crew.workspaces, crew.sideWindows, selected)} onOpen={id => workspaceLayer.open(deviceId, id, selected)} />} /></MobileSheetDrag>}
{workspaceLayer.target && <MobileWorkspaceSettings key={`workspace-settings:${workspaceLayer.target.deviceId}:${workspaceLayer.target.workspace.id}`} layer={workspaceLayer} devices={network.devices} deviceClient={id => network.clients.get(id)} onLeaveWindow={backToWindowList} />}
  </main></MobileCallLayer>;
}

export default function MobileApp({ source }) {
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const root = document.documentElement;
    const unsubscribe = subscribeMobileViewport();
    const pointer = () => { root.dataset.mobileInput = 'pointer'; };
    const keyboard = event => { if (event.key === 'Tab' || event.key.startsWith('Arrow')) root.dataset.mobileInput = 'keyboard'; };
    pointer();
    document.addEventListener('pointerdown', pointer, true);
    document.addEventListener('keydown', keyboard, true);
    return () => {
      unsubscribe();
      document.removeEventListener('pointerdown', pointer, true);
      document.removeEventListener('keydown', keyboard, true);
      delete root.dataset.mobileInput;
    };
  }, []);
  const session = useSyncExternalStore(source.subscribe, source.session);
  if (session.phase !== 'connected') return <MobileWelcome session={session} onPair={source.pair} />;
  return <ConnectedApp key={session.revision} source={source} pairingNotice={session.message} />;
}
