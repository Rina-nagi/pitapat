import { EmptyState, ErrorState } from './StatusMessage.jsx';
import useOpenLink from './useOpenLink.js';
import SidebarCreateDialog from './SidebarCreateDialog.jsx';
import WorkspaceSettingsDialog from './WorkspaceSettingsDialog.jsx';
import GlobalSettingsPage from './GlobalSettingsPage.jsx';
import ExternalMcpSettings from './ExternalMcpSettings.jsx';
import DeviceLinkCodeDialog from './DeviceLinkCodeDialog.jsx';
import ProjectSidebar from './ProjectSidebar.jsx';
import useProjectSidebar from './useProjectSidebar.js';
import ProjectCreateDialog from './board/ProjectCreateDialog.jsx';
import './sidebar-create.css';
import TodoPanel from './TodoPanel.jsx';
import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createPortal } from 'react-dom';
import DeviceSidebarSection from './DeviceSidebarSection.jsx';
import CallButton from './CallButton.jsx';
import Icon from './Icon.jsx';
import IconButton from './IconButton.jsx';
import Tooltip from './Tooltip.jsx';
import Button from './Button.jsx';
import useCrew from './useCrew.js';
import DeviceHost from './DeviceHost.jsx';
// 只为样式先后：这两个件带的 css 要排在 DeviceHost 那批前面，挪走会改层叠
import './ConversationSearchBar.jsx';
import './DesktopConversationScroll.jsx';
import DesktopSidebar from './DesktopSidebar.jsx';
import useConversationJump from './useConversationJump.js';
import { useWindowDirectoryEntry } from './windowDirectory.js';
import WindowSettings from './WindowSettings.jsx';
import { GearSixIcon } from '@phosphor-icons/react/dist/csr/GearSix';
import TelegramPairingDialog from './TelegramPairingDialog.jsx';
import { DeviceMobileIcon } from '@phosphor-icons/react/dist/csr/DeviceMobile';
import './approval.css';
import './meeting-approval.css';
import { Status } from './Conversation.jsx';
import ConversationHeader, { GroupMembers } from './ConversationHeader.jsx';
import GroupInterjectionDialog from './GroupInterjectionDialog.jsx';
import HomeGroup from './HomeGroup.jsx';
import useHomeGroup from './useHomeGroup.js';
import useGroupNames from './useGroupNames.js';
import GroupRenameDialog from './GroupRenameDialog.jsx';
import ContextMenu, { contextMenuHandlers, contextMenuRequest } from './ContextMenu.jsx';
import useMeetingRooms, { useMeetingRoster } from './useMeetingRooms.js';
import MeetingRoom from './MeetingRoom.jsx';
import MeetingList from './MeetingList.jsx';
import MeetingLobby from './MeetingLobby.jsx';
import './meeting-room.css';
import './home-group.css';
import { MeetingPendingBadge } from './MeetingApprovalCard.jsx';
import { quotaFor } from './Usage.jsx';
import Inspector from './Inspector.jsx';
import BoardPage from './board/BoardPage.jsx';
import SessionHistoryDialog from './SessionHistoryDialog.jsx';
import useNewSessionConfirm from './useNewSessionConfirm.jsx';
import useConversationMenu from './useConversationMenu.js';
import FileBrowser from './FileBrowser.jsx';
import DevicePage from './DevicePage.jsx';
import PhonePage from './PhonePage.jsx';
import PhonePairingDevices, { canChoosePhoneDevice } from './PhonePairingDevices.jsx';
import MemoryLibraryPage from './MemoryLibraryPage.jsx';
import TerminalWorkspace from './TerminalWorkspace.jsx';
import useTerminals from './useTerminals.js';
import { terminalError, deviceTerminalOffline, DEVICE_TERMINAL_OWNER } from './terminalState.js';
import TerminalBoard from './TerminalBoard.jsx';
import BoardSwitch from './BoardSwitch.jsx';
import useWindowBoard from './useWindowBoard.js';
import { FolderIcon } from '@phosphor-icons/react/dist/csr/Folder';
import ImportDialog from './ImportDialog.jsx';
import LoginDialog from './LoginDialog.jsx';
import useLoginDialog from './useLoginDialog.js';
import ConversationPage from './ConversationPage.jsx';
import GroupConversation from './GroupConversation.jsx';
import { groupRowMessages } from './groupMessages.js';
import usePrivateChat from './usePrivateChat.js';
import { canLogin } from './loginTransport.js';
import deviceAccess from './linkedDeviceAccess.mjs';
import './style.css';
import './composer.css';
import './conversation.css';
import './image-viewer.css';
import './inspector.css';
import './dashboard.css';
import './board.css';
import './login.css';
import './import.css';
import './live.css';
import './profile.css';
import './telegram-pairing.css';
import './chat-header.css';
import { browserApprovalTitle, BrowserOwner } from './BrowserPanel.jsx';
import useThreePane, { usePickedView } from './useThreePane.js';
import SidePanel, { browseInSidePanel, openBackgroundTaskInSidePanel, openBrowserInSidePanel, openFileInSidePanel, setSidePanelVisible, sidePanelIsOpen } from './SidePanel.jsx';
import { BrowserIcon } from '@phosphor-icons/react/dist/csr/Browser';
import './browser.css';
import WindowRow from './WindowRow.jsx';
import CollectedSideWindows from './CollectedSideWindows.jsx';
import CollectedSidePages from './CollectedSidePages.jsx';
import GroupCard from './GroupCard.jsx';
import { collectedCount, sideWindowFor, windowWorkspace, workspaceWindowGroups, workspaceWindowIds } from './sideWindows.js';
import { sideWindowPresentation } from './sideWindowPresentation.js';
import { brainLabel } from './brainLabel.js';
import './side-windows.css';
import { avatarFor, workspaceAvatarFor } from './avatars.js';
import { sessionChangeLocked, turnRunning, windowStatus } from './windowStatus.js';
import notifyLoginExpiries from './loginExpiryNotifications.js';
import useOrderNotifications from './useOrderNotifications.js';
import { OnboardingBanners, OnboardingChatGuide, OnboardingGuides, OnboardingOverlays, OnboardingPage } from './OnboardingShell.jsx';
import useOnboardingFlow, { onboardingSections } from './useOnboardingFlow.js';
import useMouseCopyHost from './useMouseCopyHost.jsx';

const groupFeed = ({ client, crew, ready, roster, onOpenFile }) => ({
  channel: { kind: 'group' }, messages: crew.group, fromRows: groupRowMessages, mentions: roster,
  paging: crew.groupPaging, readOlder: crew.readOlderGroup, reportKeep: crew.noteKeepGroup,
  render: messages => <GroupConversation deviceId={client.deviceId} attachmentRevision={client.revision()} loadAttachment={crew.loadAttachment} messages={messages} meetingRequests={crew.meetingRequests || []} agents={crew.agents} avatars={crew.avatars} onAnswerMeeting={crew.answerMeeting} meetingRequestsReady={ready && crew.meetingRequestsReady} fileContext={{ deviceId: client.deviceId }} attachmentLocation={client.device()?.capabilities?.includes('attachment-files') === true ? 'upload:group' : undefined} onOpenFile={onOpenFile} />,
});

function App({ client, active = true, devices = [client.device()], deviceSource, deviceClient, chatSearch, windowDirectory, onSelectDevice, onRequestLogin, onLoginConsumed, loginRequest = 0, loginNotice, onLoginRemoved, deviceNavigation, onActivateDevice, sidebarTargets, sidebarTab, onSidebarTab, deskRef }) {
  const { api, bridge, deviceId, fileService, projectService } = client;
  const access = deviceAccess[client.device()?.kind];
  const readKimiCu = bridge?.installKimiCu ? () => api('/api/integrations/kimi-cu') : undefined;
  const installKimiCu = () => {
    if (!bridge?.installKimiCu) throw new Error('当前 App 尚不支持安装入口，请更新 App。');
    return bridge.installKimiCu();
  };
  const [panelOpen, setPanelOpen] = useState(() => sidePanelIsOpen(deviceId));
  const historyReturn = useRef(null);
  const [settingsOpen, setSettingsOpen] = useState(false), [telegramOpen, setTelegramOpen] = useState(false), [linkCodeOpen, setLinkCodeOpen] = useState(false);
  const [createKind, setCreateKind] = useState(null), [deviceCollapsed, setDeviceCollapsed] = useState(false);
  const [view, setView, viewPicks] = usePickedView('dashboard'), [selection, setSelection] = useState({ deviceId, windowId: 'companion' }), [localTab, setLocalTab] = useState('workspace'), [collapsed, setCollapsed] = useState({}), [inspector, setInspector] = useState(false), [boardRoute, setBoardRoute] = useState({ layer: 'projects' }), [importOpen, setImportOpen] = useState(false), [historyOpen, setHistoryOpen] = useState(false), [searchOpen, setSearchOpen] = useState(false);
  const pane = useThreePane({ panelOpen, inspectorOpen: inspector, picks: viewPicks });
  const [phoneChoiceError, setPhoneChoiceError] = useState('');
  const choosePhoneDevice = id => {
    const target = deviceSource.devices().find(device => device.id === id);
    if (!canChoosePhoneDevice(target)) { setPhoneChoiceError('这台设备现在连不上，请重新选择。'); return; }
    setPhoneChoiceError('');
    onSelectDevice(id, 'phone');
    if (id !== deviceId) setView('dashboard');
  };
  useEffect(() => {
    if (!deviceNavigation) return;
    const section = typeof deviceNavigation.section === 'object' ? deviceNavigation.section.name : deviceNavigation.section;
    if (section === 'phone') {
      if (canChoosePhoneDevice(client.device())) setView('phone');
      else setView('dashboard');
      return;
    }
    if (section === 'conversation' || onboardingSections.includes(section)) return;
    setView(section === 'settings' ? section : 'device');
    if (['overview', 'logs', 'keys', 'usage'].includes(section)) terminals.hide(DEVICE_TERMINAL_OWNER);
    if (section === 'device-terminal') prefillDeviceTerminal(deviceNavigation.section.terminalInput);
  }, [deviceNavigation]);
  const tab = sidebarTab ?? localTab, setTab = onSidebarTab ?? setLocalTab;
  const selected = selection.windowId;
  const crew = useCrew(client, active && view === 'conversation' ? selected : null);
  const mouseCopy = useMouseCopyHost({ client, devices, deviceClient, crew, onActivateDevice });
  const flow = useOnboardingFlow({ client, devices, source: deviceSource, crew, view, setView, selected, navigation: deviceNavigation, onSelectDevice, onChatSection: () => board.save('conversation'),
    onOpenChat: windowId => { setView('conversation'); setSelection({ deviceId, windowId }); setTab('workspace'); pane.reveal(); setDeviceCollapsed(false); setInspector(false); } });
  const homeState = useHomeGroup(client, active && view === 'home-group', crew.transport === 'ready', crew.sideDirectory);
  const groupNames = useGroupNames(client, crew.transport === 'ready', active && tab === 'group' ? view : null);
  const homeGroup = { ...homeState, name: groupNames.names?.home ?? homeState.name };
  const appGroupName = groupNames.names?.app ?? '工单群';
  const homeOnly = homeGroup.enabled && homeGroup.kind === 'mousecrew';
  useEffect(() => { if (homeOnly && view === 'group') setView('home-group'); }, [homeOnly, view]);
  const [groupMenu, setGroupMenu] = useState(null), [renamingGroup, setRenamingGroup] = useState(null);
  const groupReturn = useRef(null);
  useEffect(() => { setGroupMenu(null); setRenamingGroup(null); }, [client]);
  const openGroupMenu = (request, target) => { groupReturn.current = request.anchor; onActivateDevice?.(deviceId); setGroupMenu({ target, request }); };
  const [meetingId, setMeetingId] = useState(null);
  const meetings = useMeetingRooms(client, view === 'meeting' ? meetingId : null, crew.projectsReady, crew.meetingUpdates, active);
  const roster = useMeetingRoster(crew, meetings);
  const chooseMeeting = id => { onActivateDevice?.(deviceId); setTab('group'); setMeetingId(id); setView('meeting'); };
  const { jump, leave: leaveJump } = useConversationJump({ navigation: deviceNavigation, crew, deviceId, view, selected, meetingId, homeOnly, setView, setSelection, setTab, chooseMeeting, onActivateDevice });
  useWindowDirectoryEntry(windowDirectory, deviceId, { workspaces: crew.workspaces, agents: crew.agents, sides: crew.sideWindows, avatars: crew.avatars, groupName: appGroupName, meetings: meetings.meetings });
  const createMeeting = async ({ opening, ...input }) => {
    const room = await crew.requestMeeting(input);
    chooseMeeting(room.id);
    await meetings.enterCreated(room, opening);
  };
  const conversationPane = useRef(null), terminalPositions = useRef(new Map()), loginExpiryNotices = useRef(new Set());
  const agent = crew.agents[selected]; const room = crew.rooms[selected];
  const quota = quotaFor(crew.quotas, agent?.quota, room?.provider);
  const selectedSideWindow = sideWindowFor(crew.sideWindows, selected);
  const selectedSideCollected = view === 'conversation' && selectedSideWindow?.side?.collected === true;
  const terminals = useTerminals(bridge, client.device);
  const prefillDeviceTerminal = command => terminals.prefill(DEVICE_TERMINAL_OWNER, client.device().name, command);
  const terminalDisconnected = deviceTerminalOffline(client.device());
  const terminalOpen = view === 'device' && ['local', 'ssh'].includes(client.device()?.kind) && terminals.visible(DEVICE_TERMINAL_OWNER);
  const board = useWindowBoard(client.key('window', selected), { jump, leaveJump, conversationOnly: selectedSideCollected || access?.terminal.allowed === false });
  const openDeviceTerminal = command => {
    if (!deviceTerminalOffline(client.device())) command === undefined ? terminals.show(DEVICE_TERMINAL_OWNER, undefined, client.device().name) : prefillDeviceTerminal(command);
  };
  const openTerminalPage = command => { setView('device'); prefillDeviceTerminal(command); };
  const meetingRequests = crew.meetingRequests || [];
  const pendingMeetings = meetingRequests.filter(request => request.status === 'pending').length;
  const group = view === 'group'; const key = client.key(group ? 'group' : 'window', group ? null : selected);
  if (!terminalPositions.current.has(key)) terminalPositions.current.set(key, {});
  const name = group ? appGroupName : agent?.displayName || selected;
  const presentation = sideWindowPresentation(crew.sideWindows, { id: selected, name });
  const status = windowStatus(agent, room, true, 'error');
  const washing = !group && room?.wash?.phase === 'start';
  const sessionLocked = sessionChangeLocked(room) || selectedSideCollected;
  const running = !group && turnRunning(status);
  const waitingCount = id => Object.values(crew.rooms[id]?.approvals || {}).filter(request => !request.decision).length;
  const hiddenWaiters = Object.keys(crew.agents).filter(id => waitingCount(id) && (tab !== 'workspace' || !crew.workspaces.some(workspace => workspace.windows.includes(id) && !collapsed[workspace.id])));
  const ready = crew.transport === 'ready';
  const projectSidebar = useProjectSidebar(client, active && tab === 'project' && ready);
  const backgroundScope = view === 'conversation' && agent ? JSON.stringify([key, room?.localSessionId, room?.backgroundEpoch, room?.backgroundTasks?.sessionId]) : null;
  const openBackgroundTask = task => openBackgroundTaskInSidePanel({ deviceId, windowId: selected, scope: backgroundScope, task });
  const chat = usePrivateChat(client, crew);
  const settingsWorkspace = crew.workspaces.find(workspace => workspace.id === mouseCopy.workspaceSettingsId);
  const settingsAvatarWindow = settingsWorkspace?.windows.find(id => crew.agents[id]?.transport === 'local');
  const selectedWorkspace = windowWorkspace(crew.workspaces, crew.sideWindows, selected);
  const selectedWorkspaceId = selectedWorkspace?.id || crew.workspaces[0]?.id || '';
  const groupFileContext = { deviceId };
  const login = useLoginDialog({ client, crew, ready, workspaceId: selectedWorkspaceId, request: loginRequest, notice: loginNotice, onConsumed: onLoginConsumed, onRequestLogin, onRemoved: onLoginRemoved, onOpen: () => setImportOpen(false) });
  const changeBrain = () => { setSettingsOpen(false); login.changeBrain(selected); };
  useEffect(() => { setHistoryOpen(false); setSearchOpen(false); setSettingsOpen(false); setTelegramOpen(false); }, [key, view]);
  const choose = id => { onActivateDevice?.(deviceId); setTab('workspace'); setSelection({ deviceId, windowId: id }); setView('conversation'); };
  const topicScope = useRef(null);
  topicScope.current = { active, ready, agents: crew.agents, revision: client.revision() };
  useEffect(() => () => { topicScope.current = null; }, []);
  const sendTopic = async (id, message) => {
    const scope = topicScope.current;
    if (!scope?.active || !scope.ready || !scope.agents[id]) return false;
    const sent = await crew.send(id, message), current = topicScope.current;
    if (sent === true && current?.active && current.ready && current.agents[id] && scope.revision === current.revision && scope.revision === client.revision()) { choose(id); setInspector(false); crew.setNotice('话题已发出，已打开所选窗口。'); }
    return sent;
  };
  const chooseProjectWindow = id => { onActivateDevice?.(deviceId); setSelection({ deviceId, windowId: id }); setView('conversation'); };
  useEffect(() => {
    if (typeof Notification !== 'function') return;
    notifyLoginExpiries({ agents: crew.agents, seen: loginExpiryNotices.current, createNotification: (title, options) => new Notification(title, options), focusMainWindow: bridge?.focusMainWindow, onOpen: choose });
  }, [crew.agents]);
  const { request: orderRequest, consume: consumeOrderRequest } = useOrderNotifications({ client, agents: crew.agents, onOpen: choose, onError: crew.setNotice,
    onReveal: () => { onActivateDevice?.(deviceId); setInspector(true); setSidePanelVisible(deviceId, false); setPanelOpen(false); } });
  const archive = async id => {
    await crew.archive(id);
    terminals.closeWindow(id, error => crew.setNotice(`窗口已归档，但有终端未能关闭；退出 App 时会回收。${terminalError(error)}`));
    if (view === 'conversation' && selected === id) { setView('dashboard'); setHistoryOpen(false); }
  };
  const archiveWorkspace = async workspace => {
    await crew.archiveWorkspace(workspace.id);
    for (const id of workspaceWindowIds(workspace, crew.sideWindows)) terminals.closeWindow(id, error => crew.setNotice(`工作区已归档，但有终端未能关闭；退出 App 时会回收。${terminalError(error)}`));
    if (view === 'conversation' && windowWorkspace([workspace], crew.sideWindows, selected)) { setView('dashboard'); setHistoryOpen(false); }
  };
  const conversationMenu = useConversationMenu({ trigger: historyReturn, scope: `${key}:${view}`, active }), newSession = useNewSessionConfirm({ selected, locked: sessionLocked, agent, name, changeSession: crew.changeSession });
  const openLink = useOpenLink({ scope: active ? key : null, bridge, setNotice: crew.setNotice, browse: start => {
    setPanelOpen(true); setInspector(false); return browseInSidePanel(deviceId, start);
  } });
  const renderWindowRow = ({ id, side }, collected = false) => {
    const item = crew.agents[id];
    const displayName = side?.displayName || item.displayName || id, shown = sideWindowPresentation(crew.sideWindows, { id, name: displayName }).name;
    return <WindowRow companion={{ id, workspace: windowWorkspace(crew.workspaces, crew.sideWindows, id), agents: crew.agents, sides: crew.sideWindows }} key={id} id={id} name={displayName} displayName={shown} brain={side?.brain ? brainLabel({ ...side.brain, effort: side.effort }, crew.providers) : undefined} avatar={crew.avatars[id] || avatarFor(id, undefined, shown)} status={windowStatus(item, crew.rooms[id], true, 'error')} humanReviewHold={item.humanReviewHold} modelFailure={item.modelFailure} quotaSwap={item.quotaSwap} sideThread={side?.side?.parentThread} collected={collected} approvalCount={waitingCount(id)} selected={active && view === 'conversation' && selected === id} onSelect={() => choose(id)} onRename={value => crew.saveName(id, value)} onSaveAvatar={blob => crew.saveAvatar(id, blob)} onArchive={() => archive(id)} callBridge={bridge} deviceId={deviceId} />;
  };
  const openMeetingCreate = () => { onActivateDevice?.(deviceId); setCreateKind('meeting'); };
  const meetingSidebar = <MeetingList meeting={meetings} selected={active && view === 'meeting' ? meetingId : null} onSelect={chooseMeeting} onCreate={openMeetingCreate} onViewAll={() => chooseMeeting(null)} onContextMenu={(event, room) => openGroupMenu(contextMenuRequest(event), { group: 'meeting', id: room.id, name: room.topic })} />;
  const contextMeeting = groupMenu?.target.group === 'meeting' ? meetings.meetings.find(room => room.id === groupMenu.target.id) : null;
  const groupRenameDisabled = !ready || (groupMenu?.target.group === 'meeting' ? !contextMeeting || contextMeeting.status === 'ended' || !!contextMeeting.archiveFile : !groupNames.loaded);
  const meetingPane = meetingId ? <MeetingRoom key={meetingId} jump={jump} onLeaveJump={leaveJump} meeting={meetings} roster={roster} avatars={crew.avatars} profile={crew.profile} client={client} fileContext={groupFileContext} onOpenFile={openFileInSidePanel} onOpenLink={openLink} /> : <MeetingLobby meeting={meetings} onSelect={chooseMeeting} onCreate={openMeetingCreate} />;
  const sidebarContent = <>{tab === 'project' && <ProjectSidebar data={projectSidebar} client={client} crew={crew} selected={active && view === 'conversation' ? selected : null} onOpenWindow={chooseProjectWindow} onOpenBoard={route => { setBoardRoute(route); setView('board'); }} />}{tab === 'group' && groupNames.error && <ErrorState>{groupNames.error} <Button size="compact" disabled={!ready} onClick={groupNames.refresh}>重试</Button></ErrorState>}{tab === 'workspace' && crew.workspaces.map(workspace => {
    const workspaceWindows = workspaceWindowGroups(workspace, crew.agents, crew.sideWindows), collected = collectedCount(crew.sideWindowWorkspaces, workspace.id);
    return <section className="workspace" key={workspace.id} data-room={workspace.id}><div className="workspace-heading"><button className="workspace-toggle" aria-expanded={!collapsed[workspace.id]} onClick={() => setCollapsed(current => ({ ...current, [workspace.id]: !current[workspace.id] }))}><span lang={/^[\p{Script=Latin}\p{Number}\p{Punctuation}\p{Separator}]+$/u.test(workspace.displayName || workspace.id) ? 'en' : undefined}>{workspace.displayName || workspace.id}</span></button><div className="workspace-actions"><Tooltip text="工作区设置"><IconButton aria-label={`设置${workspace.displayName || workspace.id}工作区`} disabled={!ready} onClick={() => mouseCopy.openWorkspaceSettings(workspace.id)}><GearSixIcon size={17} weight="light" /></IconButton></Tooltip>{canLogin(client.device()) && <Tooltip text="新建窗口"><IconButton aria-label={`在${workspace.displayName || workspace.id}新建窗口`} disabled={!ready} onClick={() => { onActivateDevice?.(deviceId); login.open(workspace.id, true); }}><Icon name="plus" size={19} /></IconButton></Tooltip>}</div></div>{!collapsed[workspace.id] && workspaceWindows.awake.length + collected > 0 && <GroupCard avatars>{workspaceWindows.awake.map(item => renderWindowRow(item))}<CollectedSideWindows count={collected}><CollectedSidePages api={crew.api} directory={crew.sideDirectory} workspace={workspace.id} count={collected} agents={crew.agents} sides={crew.sideWindows} renderRow={item => renderWindowRow(item, true)} /></CollectedSideWindows></GroupCard>}{!collapsed[workspace.id] && !workspaceWindows.awake.length && !collected && <div className="empty-workspace"><EmptyState as="div">还没有窗口</EmptyState></div>}</section>;
  })}{tab === 'group' && !homeOnly && <button className={`session ${active && view === 'group' ? 'selected' : ''}`} {...contextMenuHandlers(request => openGroupMenu(request, { group: 'app', name: appGroupName }))} onClick={() => { onActivateDevice?.(deviceId); setView('group'); }}><Status status={ready ? 'idle' : 'error'} /><span>{appGroupName}</span><MeetingPendingBadge count={pendingMeetings} /></button>}{tab === 'group' && homeGroup.enabled && <button className={`session ${active && view === 'home-group' ? 'selected' : ''}`} {...contextMenuHandlers(request => openGroupMenu(request, { group: 'home', name: homeGroup.name || '家里的群' }))} onClick={() => { onActivateDevice?.(deviceId); setView('home-group'); }}><Status status={homeGroup.connected ? 'idle' : 'error'} /><span className="home-sidebar-name">{homeGroup.name}</span>{!homeGroup.connected && <small className="home-sidebar-state">没连上</small>}{homeGroup.unread > 0 && <span className="home-unread" aria-label={`${homeGroup.unread}条未读`}>{homeGroup.unread}</span>}</button>}{tab === 'group' && meetingSidebar}{hiddenWaiters.length > 0 && <section className="approval-inbox" aria-label="等待工具确认的窗口"><h3>等你确认</h3>{hiddenWaiters.map(id => {
    const name = crew.agents[id].displayName || id;
    const presentation = sideWindowPresentation(crew.sideWindows, { id, name });
    return <Tooltip key={id}><button aria-label={name} onClick={() => tab === 'project' ? chooseProjectWindow(id) : choose(id)}><img src={crew.avatars[id] || avatarFor(id, undefined, presentation.name)} alt="" /><span className="approval-window-name">{presentation.thread ? <><span className="approval-window-label">{presentation.name}</span><small className="approval-window-thread">{presentation.thread}</small></> : presentation.name}</span><span className="window-approval-badge">等你确认 · {waitingCount(id)}</span></button></Tooltip>;
  })}</section>}</>;
  const sidebarSection = tab === 'project' ? (active ? sidebarContent : null) : <DeviceSidebarSection device={client.device()} source={deviceSource} collapsed={deviceCollapsed} onToggle={() => setDeviceCollapsed(value => !value)} onSelect={onSelectDevice}>{sidebarContent}</DeviceSidebarSection>;
  return <div ref={deskRef} hidden={!active} data-device={deviceId} className={`desktop ${globalThis.navigator?.platform?.startsWith('Mac') ? 'macos' : ''} ${inspector ? 'inspector-open' : ''} ${panelOpen ? 'side-panel-open' : ''} ${pane.collapsed ? 'sidebar-hidden' : ''} ${pane.floating ? 'sidebar-floating' : ''}`} style={pane.style} onDragOver={e => e.preventDefault()} onDrop={e => e.preventDefault()}>
    <div className="windowbar"><div className="window-toolbar"><Tooltip><IconButton ref={pane.trigger} className="window-sidebar-toggle" aria-label={pane.collapsed && !pane.floating ? '展开侧栏' : '收起侧栏'} aria-expanded={!pane.collapsed || pane.floating} onClick={pane.toggle}><Icon name="sidebar" size={15} /></IconButton></Tooltip><span className="window-title">Pitapat</span></div><header className="conversation-header">{view === 'memory' || view === 'guides' || view === 'onboarding' || view === 'dashboard' || view === 'files' || view === 'device' || view === 'phone' || view === 'phone-devices' || view === 'board' || view === 'settings' ? <div className="dashboard-caption">{view === 'memory' ? '记忆库' : view === 'guides' ? '用户指南' : view === 'onboarding' ? '首次使用' : view === 'device' ? client.device()?.name : view === 'files' ? '文件' : view === 'phone-devices' ? '手机配对' : view === 'phone' ? `手机 · ${client.device().name}` : view === 'board' ? '项目与线程' : view === 'settings' ? '全局设置' : 'Dashboard'}</div> : view === 'meeting' ? <div className="home-group-heading"><h2>{meetings.room?.topic || '会议室'}</h2></div> : view === 'home-group' ? <div className="home-group-heading"><h2>{homeGroup.name || '家里的群'}</h2><small>经家桥</small><small className={`home-link-state${homeGroup.connected ? '' : ' offline'}`}><Status status={homeGroup.connected ? 'idle' : 'error'} />{homeGroup.connected ? '连着' : '没连上'}</small>{homeGroup.enabled && <GroupInterjectionDialog key="home" api={api} group="home" name={homeGroup.name || '家里的群'} messages={homeGroup.messages} />}</div> : group ? <div className="group-heading"><Tooltip text={name}><h2 className="group-title">{name}</h2></Tooltip><GroupMembers agents={roster} rooms={crew.rooms} avatars={crew.avatars} onRename={crew.saveName} onArchive={archive} connected={ready} /><GroupInterjectionDialog key="app" api={api} group="app" name={name} profile={crew.profile} agents={roster} sideDirectory={crew.sideDirectory} /></div> : <ConversationHeader companion={{ id: selected, workspace: selectedWorkspace, agents: crew.agents, sides: crew.sideWindows }} name={name} presentation={presentation} brain={presentation.brain ? brainLabel({ ...presentation.brain, effort: presentation.effort }, crew.providers) : undefined} avatar={crew.avatars[selected] || avatarFor(selected, undefined, presentation.name)} status={status} humanReviewHold={agent?.humanReviewHold} modelFailure={agent?.modelFailure} quotaSwap={agent?.quotaSwap} archived={!!jump?.archived} onRename={value => crew.saveName(selected, value)} />}<div className="header-actions">{(view === 'memory' || view === 'files' || view === 'device' || view === 'phone' || view === 'phone-devices' || view === 'board' || view === 'settings') && <Tooltip><button className="conversation-menu-button" aria-label="返回" onClick={() => setView('dashboard')}><Icon name="back" size={15} /></button></Tooltip>}{view === 'conversation' && <TodoPanel key={selected} todo={room?.todo} disconnected={room?.disconnected} containerRef={conversationPane} />}{bridge?.navigateBrowser && !panelOpen && <BrowserOwner state={crew.browserOwner} agents={crew.agents} avatars={crew.avatars} onOpen={() => { openBrowserInSidePanel(deviceId); setPanelOpen(true); setInspector(false); }} />}{bridge?.navigateBrowser && <Tooltip text={panelOpen ? '收起浏览器和文件' : '打开浏览器和文件'}><button className="conversation-menu-button" aria-label={panelOpen ? '收起浏览器和文件' : '打开浏览器'} aria-expanded={panelOpen} onClick={() => { setSidePanelVisible(deviceId, !panelOpen); setPanelOpen(!panelOpen); setInspector(false); }}><BrowserIcon size={16} weight="light" /></button></Tooltip>}{view === 'conversation' && board.mode !== 'terminal' && <Tooltip text="在这扇窗里搜"><IconButton aria-label="在这扇窗里搜" aria-pressed={searchOpen} onClick={() => setSearchOpen(true)}><Icon name="search" size={16} /></IconButton></Tooltip>}{view === 'conversation' && !selectedSideCollected && access?.terminal.allowed !== false && <BoardSwitch mode={board.mode} onChange={board.choose} />}{view === 'conversation' && agent?.transport === 'local' && <Tooltip text="配对手机（Telegram）"><button className="conversation-menu-button" aria-label="配对手机" onClick={() => setTelegramOpen(true)}><DeviceMobileIcon size={16} weight="light" /></button></Tooltip>}{view === 'conversation' && agent?.transport === 'local' && <Tooltip><button className="conversation-menu-button" aria-label="窗口设置" onClick={() => setSettingsOpen(true)}><GearSixIcon size={16} weight="light" /></button></Tooltip>}{view === 'conversation' && <CallButton bridge={bridge} deviceId={deviceId} agent={agent} windowId={selected} name={name} onNotice={crew.setNotice} />}{view === 'conversation' && <div className="menu-anchor"><Tooltip text="会话：新会话、会话记录"><button ref={historyReturn} className="conversation-menu-button" aria-label="会话菜单" aria-expanded={conversationMenu.open} onClick={conversationMenu.toggle}><Icon name="dots" size={18} /></button></Tooltip>{conversationMenu.open && <div ref={conversationMenu.surface} className="popup"><button disabled={!ready || !agent || sessionLocked} onClick={() => conversationMenu.choose(newSession.request)}>新会话</button><button disabled={!ready || !agent} onClick={() => conversationMenu.choose(() => setHistoryOpen(true))}>会话记录</button></div>}</div>}<Tooltip><button className="inspector-toggle" aria-label={inspector ? '收起右侧栏' : '展开右侧栏'} aria-expanded={inspector} onClick={() => { const next = !inspector; setInspector(next); if (next) { setSidePanelVisible(deviceId, false); setPanelOpen(false); } }}><Icon name="sidebar" size={15} /></button></Tooltip></div></header></div>
    <div ref={pane.room} className="app-layout"><DesktopSidebar surface={pane.surface} crew={crew} view={view} onView={setView} tab={tab} onTab={setTab} pendingMeetings={pendingMeetings} active={active} ready={ready} devices={devices} deviceSource={deviceSource} deviceClient={deviceClient} onSelectDevice={onSelectDevice} onOpenCopy={mouseCopy.openCopy} sidebarTargets={sidebarTargets} content={sidebarSection} canCreate={tab !== 'project' || projectSidebar.writable} onCreate={setCreateKind} chatSearch={chatSearch} windowDirectory={windowDirectory} />
    <div className="side-panel-workspace"><main ref={conversationPane} className="conversation-pane"><OnboardingBanners flow={flow} view={view} navigation={deviceNavigation} />{crew.notice && <div className="live-notice" role="status"><span>{crew.notice}</span><button className="close-button" aria-label="Dismiss notification" onClick={() => crew.setNotice('')}><Icon name="close" size={12} /></button></div>}{mouseCopy.notice}{access?.terminal.allowed !== false && bridge?.openTerminal && <TerminalWorkspace store={terminals} activeWindow={active && terminalOpen ? DEVICE_TERMINAL_OWNER : null} deviceName={devices.length > 1 ? client.device()?.name : undefined} offline={terminalDisconnected} fileContext={groupFileContext} onOpenFile={openFileInSidePanel} />}<OnboardingGuides flow={flow} visible={view === 'guides' && active} client={client} devices={devices} deviceClient={deviceClient} onSelectDevice={onSelectDevice} onReturn={() => { setView('guides'); onActivateDevice?.(deviceId); }} onHome={() => setView('dashboard')} />{flow.inOnboarding ? <OnboardingPage flow={flow} client={client} devices={devices} source={deviceSource} deviceClient={deviceClient} onSelectDevice={onSelectDevice} onHome={() => setView('dashboard')} onSettings={id => { setView('dashboard'); onSelectDevice(id, 'keys'); }} /> : view === 'guides' ? null : view === 'dashboard' ? <section className="dashboard-surface"><div className="dashboard-home"><img className="dashboard-mascot" src="./assets/dashboard-mascot.png" alt="Mouse illustration" /><div className="dashboard-cards">{[['Login', '登录', 'login', '选择工作区，连接你的账号。'], ['Import conversations', '导入对话', 'import', '导入聊天应用或命令行工具里的会话。'], ['用户指南', '用户指南', 'guide', '使用指南 · 常见问题 · 搬家']].filter(([key]) => key === 'Login' ? canLogin(client.device()) : key === 'Import conversations' ? !!bridge?.importConversation : true).map(([key, title, icon, description]) => <button className="dashboard-card" key={key} onClick={() => { if (icon === 'guide') flow.openGuides(); else if (key === 'Login') login.open('', false); else setImportOpen(true); }}><Icon name={icon} size={16} weight="thin" /><h2>{title}</h2><p>{description}</p></button>)}<button className="dashboard-card" onClick={() => setView('files')}><FolderIcon size={16} weight="light" /><h2>文件</h2><p>查看工位里的文件、项目的功能地图和架构图。</p></button><button className="dashboard-card" onClick={() => setView('memory')}><Icon name="guide" size={16} weight="light" /><h2>记忆库</h2><p>导入、记忆条目与召回监控。</p></button>{access?.phones.allowed !== false && <button className="dashboard-card" onClick={() => { setPhoneChoiceError(''); setView('phone-devices'); }}><DeviceMobileIcon size={16} weight="light" /><h2>手机配对</h2><p>选设备、扫码配对或管理已配对的手机。</p></button>}<button className="dashboard-card" data-tour="projects" onClick={() => { setBoardRoute({ layer: 'projects' }); setView('board'); }}><Icon name="panel" size={16} weight="light" /><h2>项目与线程</h2><p>按项目看功能地图、每条线的进度和所有待拍板事项。</p></button></div></div></section> : view === 'settings' ? active && <GlobalSettingsPage api={api} bridge={deviceClient(devices.find(device => device.kind === 'local')?.id)?.bridge} localClient={deviceClient(devices.find(device => device.kind === 'local')?.id)} onLink={setLinkCodeOpen} devices={devices} workspaces={crew.workspaces} agents={crew.agents} crew={crew} homeEnabled={homeGroup.enabled} disabled={!ready} navigation={deviceNavigation} mcp={access?.mcp.allowed !== false && <ExternalMcpSettings client={client} workspaces={crew.workspaces} disabled={!ready} />} /> : view === 'memory' ? active && <MemoryLibraryPage key={client.revision()} client={client} workspaces={crew.workspaces} agents={crew.agents} connected={ready} /> : view === 'phone-devices' ? active && access?.phones.allowed !== false && <PhonePairingDevices devices={devices} onChoose={choosePhoneDevice} error={phoneChoiceError} /> : view === 'phone' ? active && access?.phones.allowed !== false && <PhonePage client={client} devices={devices} deviceClient={deviceClient} /> : view === 'device' ? <DevicePage client={client} navigation={deviceNavigation} onRetryDevice={deviceSource?.retry} agents={crew.agents} sideWindows={crew.sideWindows} workspaces={crew.workspaces} active={active} visible={!terminalOpen} rooms={crew.rooms} abort={crew.abort} setNotice={crew.setNotice} onOpenTerminal={access?.terminal.allowed !== false && bridge?.openTerminal ? openDeviceTerminal : undefined} onOpenSettings={() => onSelectDevice(deviceId, 'settings')} onChangeBrain={login.changeBrain} onOpenLink={openLink} onOpenCopy={mouseCopy.openCopy} /> : view === 'files' ? <FileBrowser deviceId={deviceId} files={fileService} projects={projectService} revision={crew.projectRevision} connected={ready} projectsReady={crew.projectsReady} devices={devices} deviceClient={deviceClient} active={active} /> : view === 'board' ? <BoardPage api={api} active={active} orders={crew.orders} bridge={bridge} isLocal={client.device()?.kind === 'local'} route={boardRoute} onRoute={setBoardRoute} workspaces={crew.workspaces} agents={crew.agents} sideWindows={crew.sideWindows} sideDirectory={crew.sideDirectory} queued={crew.sideWindowQueued} sideWindowWorkspaces={crew.sideWindowWorkspaces} refreshSideWindows={crew.refreshSideWindows} onOpenWindow={choose} onNotice={crew.setNotice} onShowWorkspace={() => { setTab('workspace'); pane.reveal(); }} avatars={crew.avatars} fileContext={groupFileContext} onOpenFile={openFileInSidePanel} /> : view === 'meeting' ? meetingPane : view === 'home-group' ? <HomeGroup group={homeGroup} sideWindows={crew.sideWindows} client={client} active={active} fileContext={groupFileContext} onOpenFile={openFileInSidePanel} jump={jump} onLeaveJump={leaveJump} /> : <ConversationPage Board={TerminalBoard} boardMode={board.mode} readingPosition={terminalPositions.current.get(key)} client={client} bridge={bridge} crew={crew} chat={chat} scope={key} selected={selected} groupFeed={group ? groupFeed({ client, crew, ready, roster, onOpenFile: openFileInSidePanel }) : null} stickDeps={[room?.approvals, crew.meetingRequests]} name={name} agent={agent} room={room} status={status} running={running} washing={washing} sessionLocked={sessionLocked} collected={selectedSideCollected} ready={ready} active={active} searchActive={active && view === 'conversation'} searchOpen={searchOpen} onSearchOpen={setSearchOpen} onSearchJump={hit => onSelectDevice(deviceId, { name: 'conversation', windowId: selected, hit })} workspace={selectedWorkspace} quota={quota} jump={jump} onLeaveJump={leaveJump} approvalTitle={browserApprovalTitle} emptyChat={flow.chatGuide(selected, room?.paging) && <OnboardingChatGuide flow={flow} client={client} onDraft={text => chat.setDraft(key, text)} />} backgroundScope={backgroundScope} onOpenBackgroundTask={openBackgroundTask} onOpenFile={openFileInSidePanel} onOpenLink={openLink} onRelogin={() => login.relogin(selected)} onNewSession={newSession.request} onOpenWorkspaceSection={(id, section) => mouseCopy.openWorkspaceSettings(id, { section })} />}</main><SidePanel client={client} bridge={bridge} taskScope={backgroundScope} taskRoom={room} taskDisconnected={!ready || room?.disconnected || room?.backgroundTasks?.unavailable} taskDisabled={!ready || selectedSideCollected} onTaskSend={crew.send} owner={crew.browserOwner} agents={crew.agents} avatars={crew.avatars} active={active} narrow={pane.narrow} room={pane.room} onOpenChange={setPanelOpen} onActivate={() => { onActivateDevice?.(deviceId); setPanelOpen(true); setInspector(false); }} onRetryDevice={id => deviceSource?.retry?.(id)} layoutKey={`${pane.collapsed}:${view}:${inspector}`} /></div><Inspector api={api} orderRequest={orderRequest} onOrderRequestOpened={consumeOrderRequest} client={client} rooms={crew.rooms} workspaces={crew.workspaces} sideWindows={crew.sideWindows} sideDirectory={crew.sideDirectory} connected={ready} abort={crew.abort} setNotice={crew.setNotice} onOpenWindow={choose} onSaveSettings={crew.saveSettings} onChangeSession={crew.changeSession} onSendTopic={sendTopic} open={active && inspector} onClose={() => setInspector(false)} orders={crew.orders} orderRows={crew.orderRows} orderSequences={crew.orderSequences} refreshOrders={crew.refreshOrders} providers={crew.providers} agents={crew.agents} avatars={crew.avatars} onSaveAvatar={crew.saveAvatar} onOpenBoard={route => { setBoardRoute(route); setView('board'); setInspector(false); }} /></div>    {sidebarTargets && createPortal(sidebarSection, sidebarTargets.get(deviceId), deviceId)}
    {settingsWorkspace && active && <WorkspaceSettingsDialog key={settingsWorkspace.id} openSection={mouseCopy.workspaceSettingsSection} onOpenFile={openFileInSidePanel} workspace={settingsWorkspace} windowNames={Object.fromEntries(Object.entries(crew.agents).map(([id, agent]) => [id, agent.displayName]))} sideDirectory={crew.sideDirectory} client={client} devices={devices} deviceClient={deviceClient} overrideWindows={workspaceWindowIds(settingsWorkspace, crew.sideWindows).filter(id => crew.agents[id]?.workDirOverride).map(id => ({ id, name: crew.agents[id].displayName || id }))} windowId={settingsAvatarWindow} sideWindowWorkspaces={crew.sideWindowWorkspaces} refreshSideWindows={crew.refreshSideWindows} avatar={crew.avatars[settingsAvatarWindow] || workspaceAvatarFor(settingsWorkspace, crew.agents, crew.sideWindows)} disabled={!ready} onSave={input => crew.saveWorkspace(settingsWorkspace.id, input)} onSaveAvatar={settingsAvatarWindow ? blob => crew.saveWorkspaceAvatar(settingsWorkspace.id, blob) : undefined} hasNonLocalWindows={settingsWorkspace.windows.some(id => crew.agents[id] && crew.agents[id].transport !== 'local')} onArchive={() => archiveWorkspace(settingsWorkspace)} {...mouseCopy.settingsExtras(settingsWorkspace, !ready)} mcp={{ workspaces: crew.workspaces, onOpenGlobalSettings: () => onSelectDevice(deviceId, 'settings') }} onClose={mouseCopy.closeWorkspaceSettings} />}
    {active && mouseCopy.dialog}
    {groupMenu && <ContextMenu request={groupMenu.request} label="群聊菜单" onClose={() => setGroupMenu(null)} items={[{ label: '重命名', disabled: groupRenameDisabled, onSelect: () => setRenamingGroup(groupMenu.target) }]} />}
    {renamingGroup && <GroupRenameDialog key={`${renamingGroup.group}:${renamingGroup.id || ''}`} group={renamingGroup.group} name={renamingGroup.name} returnFocusRef={groupReturn} onClose={() => setRenamingGroup(null)} onSave={value => renamingGroup.group === 'meeting' ? meetings.rename(renamingGroup.id, value) : groupNames.rename(renamingGroup.group, value)} />}
    {createKind === 'project' && <ProjectCreateDialog api={api} initial={{}} projects={projectSidebar.projects.items} onClose={() => setCreateKind(null)} onCreated={project => { projectSidebar.created(project); setCreateKind(null); }} />}
    {createKind && createKind !== 'project' && <SidebarCreateDialog deviceName={devices.length > 1 ? client.device()?.name : undefined} pickDirectory={bridge?.pickLoginDirectory} kind={createKind} agents={roster} connected={ready} onCreateWorkspace={crew.createWorkspace} onRequestMeeting={createMeeting} onClose={() => setCreateKind(null)} />}
    {telegramOpen && agent && <TelegramPairingDialog key={selected} name={name} disabled={!ready} onRead={() => crew.readTelegram(selected)} onConnect={token => crew.connectTelegram(selected, token)} onDisconnect={() => crew.disconnectTelegram(selected)} onOpenLink={openLink} onClose={() => setTelegramOpen(false)} />}
    {settingsOpen && agent && <WindowSettings key={selected} name={name} runner={agent.runner} transport={agent.transport} provider={agent.provider} account={agent.claudeAccount} capabilities={agent.capabilities} model={agent.model} launchReady={agent.launchReady} client={client} windowId={selected} workspaceId={selectedWorkspace?.id} isMainWindow={!selectedSideWindow} onChangeBrain={ready && canLogin(client.device()) && selectedWorkspace ? changeBrain : undefined} permissions={agent.permissions} kimiCu={agent.kimiCu} compactKind={agent.compactKind} lifetick={agent.lifetick} wakeMessage={agent.wakeMessage} idleShutdown={agent.idleShutdown} washRule={agent.washRule} autoWash={agent.autoWash} autoWashActive={agent.autoWashActive} autoCompact={agent.autoCompact} autoCompactAvailable={agent.autoCompactAvailable} context={room?.context} compactions={room?.compactions} quota={quota} speed={room?.speed} onReadKimiCu={readKimiCu} onInstallKimiCu={bridge?.installKimiCu ? installKimiCu : undefined} disabled={!ready || !agent.launchReady} onSave={settings => crew.saveSettings(selected, settings)} onClose={() => setSettingsOpen(false)} />}
    {importOpen && bridge?.importConversation && <ImportDialog client={client} workspaces={crew.workspaces} sides={crew.sideWindows} windows={crew.agents} selectedWindowId={selected} onClose={() => setImportOpen(false)} onImported={id => crew.loadSessions(id)} onOpenWindow={id => { setImportOpen(false); setTab('workspace'); choose(id); }} />}
    <OnboardingOverlays flow={flow} devices={devices} deviceId={deviceId} onSelectDevice={onSelectDevice} onOpenTerminal={openTerminalPage} />
    {login.dialog && <LoginDialog onOpenFile={openFileInSidePanel} onOpenTerminal={openTerminalPage} client={client} devices={devices} deviceClient={deviceClient} onWarning={crew.setNotice} onResumeSideWindow={crew.resumeSideWindow} workspaces={crew.workspaces} sides={crew.sideWindows} windows={crew.agents} {...login.dialog} onCompleted={id => { crew.refreshCrew(); login.close(); setTab('workspace'); choose(id); }} />}
    {linkCodeOpen && <DeviceLinkCodeDialog bridge={deviceClient(devices.find(device => device.kind === 'local')?.id)?.bridge} onClose={() => setLinkCodeOpen(false)} />}
    {newSession.dialog}{historyOpen && <SessionHistoryDialog key={selected} api={api} windowId={selected} runner={agent?.runner} running={running} locked={sessionLocked} exportConversation={bridge?.exportConversation} returnFocusRef={historyReturn} onSwitch={id => crew.changeSession(selected, id)} onClose={() => setHistoryOpen(false)} />}
  </div>;
}
createRoot(document.getElementById('root')).render(<DeviceHost Component={App} />);
