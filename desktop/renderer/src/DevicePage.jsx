import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Status } from './Conversation.jsx';
import DeviceAgents from './DeviceAgents.jsx';
import AgentConfirmDialog from './AgentConfirmDialog.jsx';
import DeviceLogs from './DeviceLogs.jsx';
import DeviceUsage from './DeviceUsage.jsx';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import useDeviceHealth from './useDeviceHealth.js';
import useDeviceActions from './useDeviceActions.js';
import { backendNow, duration } from './deviceClock.js';
import { deviceTerminalOffline } from './terminalState.js';
import DeviceConnectionStatus from './DeviceConnectionStatus.jsx';
import { deviceConnection } from './deviceConnection.js';
import BackendRecovery from './BackendRecovery.jsx';
import RestartBackendDialog from './RestartBackendDialog.jsx';
import RemoteBackendInstall from './RemoteBackendInstall.jsx';
import DeviceKeys from './DeviceKeys.jsx';
import DeviceKeyDialog from './DeviceKeyDialog.jsx';
import DeviceProviderDialog from './DeviceProviderDialog.jsx';
import DeviceProviderDeleteDialog, { useProviderDelete } from './DeviceProviderDeleteDialog.jsx';
import ResidentServices from './ResidentServices.jsx';
import DeviceResources from './DeviceResources.jsx';
import DeviceArchiveMove from './DeviceArchiveMove.jsx';
import Button from './Button.jsx';
import TabList, { tabPanel } from './TabList.jsx';
import deviceAccess from './linkedDeviceAccess.mjs';
import './device-page.css';

const navigationTabs = { logs: 'logs', keys: 'login', usage: 'usage' };

function useUsageDetail(page, recovery) {
  const [usageDetail, setUsageDetail] = useState(false), usageScroll = useRef(0);
  const openUsageDetail = value => { if (value) usageScroll.current = page.current?.scrollTop || 0; setUsageDetail(value); };
  useLayoutEffect(() => { if (page.current) page.current.scrollTop = usageDetail ? 0 : usageScroll.current; }, [usageDetail]);
  useEffect(() => { if (recovery) setUsageDetail(false); }, [recovery]);
  return [usageDetail, setUsageDetail, openUsageDetail];
}

function useDeviceNavigation({ navigation, page, active, visible, mobileView, recovery, usageDetail, setUsageDetail }) {
  const [tab, setTab] = useState('overview');
  const handledNavigation = useRef(null), navigationScroll = useRef(null);
  const stopFollow = () => { navigationScroll.current?.observer.disconnect(); navigationScroll.current = null; };
  const followScroll = event => { if (navigationScroll.current && event.currentTarget.scrollTop !== navigationScroll.current.top) stopFollow(); };
  useLayoutEffect(() => {
    if (!navigation || handledNavigation.current === navigation || !active || !visible || mobileView || !page.current) return;
    if (usageDetail) { setUsageDetail(false); return; }
    let follow;
    if (recovery && navigation.section === 'logs') {
      const section = page.current.querySelector('.device-recovery-tail');
      if (!section) return;
      const container = page.current;
      const align = () => { section.scrollIntoView({ block: 'start' }); follow.top = container.scrollTop; };
      follow = { observer: new ResizeObserver(() => { if (navigationScroll.current === follow) align(); }) };
      navigationScroll.current = follow; align(); follow.observer.observe(container.firstElementChild);
    } else {
      setTab(navigationTabs[navigation.section] || 'overview');
      page.current.scrollTop = 0;
    }
    handledNavigation.current = navigation;
    return () => { if (navigationScroll.current === follow) stopFollow(); };
  }, [navigation, active, visible, mobileView, usageDetail, recovery]);
  return { tab, setTab, stopFollow, followScroll };
}

export default function DevicePage({ client, navigation, agents, sideWindows, workspaces, active, visible = true, rooms = {}, abort, setNotice, onRetryDevice, onOpenTerminal, onOpenSettings, onChangeBrain, onOpenLink, onOpenCopy, mobileView = null, mobileConnection = null, onSelect, renderMobileControls }) {
  const state = useDeviceHealth(client, active && visible && (!mobileConnection || mobileConnection.connected));
  const [tick, setTick] = useState(() => performance.now());
  const page = useRef(null);
  const device = mobileConnection && !mobileConnection.connected ? { ...state.device, state: mobileConnection.unreachable ? 'offline' : 'connecting' } : state.device;
  const connected = active && visible && device?.state === 'ready';
  const remote = state.device?.kind === 'ssh', local = state.device?.kind === 'local';
  const access = deviceAccess[state.device?.kind], linked = !mobileView && !!access;
  const recovery = active && visible && ((remote && state.device?.state === 'backend_down') || (local && ['error', 'backend_down'].includes(state.device?.state)));
  const backendAvailable = connected || recovery;
  const [usageDetail, setUsageDetail, openUsageDetail] = useUsageDetail(page, recovery);
  const { tab, setTab, stopFollow, followScroll } = useDeviceNavigation({ navigation, page, active, visible, mobileView, recovery, usageDetail, setUsageDetail });
  const [confirmAction, setConfirmAction] = useState(null), actionTarget = useRef(null);
  const closeAction = () => { actionTarget.current = null; setConfirmAction(null); };
  useEffect(() => { closeAction(); }, [connected, state.revision, mobileView]);
  const confirmAgent = agents[confirmAction?.id];
  useEffect(() => { if (confirmAction && !confirmAgent) closeAction(); }, [confirmAction, confirmAgent]);
  const [swapTarget, setSwapTarget] = useState(null), [editTarget, setEditTarget] = useState(null), [keyRevision, setKeyRevision] = useState(0);
  const refreshKeys = () => setKeyRevision(value => value + 1);
  const providerDelete = useProviderDelete(client, refreshKeys);
  const providerActionOpen = !!(swapTarget || editTarget || providerDelete.target);
  useEffect(() => { if (recovery) { setSwapTarget(null); setEditTarget(null); providerDelete.dialog.onClose(); } }, [recovery]);
  useEffect(() => {
    if (!connected) return;
    setTick(performance.now());
    const timer = setInterval(() => setTick(performance.now()), 1000);
    return () => clearInterval(timer);
  }, [connected]);
  const now = backendNow(state.clock, tick), capabilities = state.health?.capabilities || [];
  const canRestart = capabilities.includes('agent-restart-wake');
  const { pending, restarting, confirmRestart, setConfirmRestart, tailRefresh, onAction, restartBackend, requestRestart } = useDeviceActions(client, { active, visible, recovery, connected, canRestart, agents, rooms, abort, setNotice });
  const current = useRef(null);
  current.current = { active, visible, connected, mobileView };
  const requestAction = (id, action) => {
    if (action === 'wake') return onAction(id, action);
    if (actionTarget.current || !current.current.connected || current.current.mobileView !== 'device') return;
    const target = { id, action, revision: client.revision() }; actionTarget.current = target; setConfirmAction(target);
  };
  const confirmAgentAction = () => {
    const target = actionTarget.current; closeAction();
    if (target && target.revision === client.revision() && current.current.mobileView === 'device') return onAction(target.id, target.action);
  };
  const uptime = now != null && state.clock?.startedAt != null ? duration(now - state.clock.startedAt) : null;
  const waiting = '连上以后这里接着显示';
  const logMessage = !connected ? <p className="device-note">{waiting}</p> : !state.health ? <LoadingState>正在读后台状态…</LoadingState> : <p className="device-note">这台的后台版本旧，还没有日志本</p>;
  const linkedNote = linked && <p className="device-note">{state.device.role === 'main' ? '主设备' : '已关联设备'} · 关联码</p>;
  const backendSection = <section className="device-section device-backend" aria-labelledby={`${client.deviceId}-backend-heading`}><h2 id={`${client.deviceId}-backend-heading`}>后台</h2>{connected ? <><p className="device-backend-state"><Status status="idle" /><span>在跑{uptime ? ` · 已经起来 ${uptime}` : ''}</span></p>{state.error && <ErrorState>{state.error}</ErrorState>}</> : <><p className="device-backend-state"><Status status={device?.state === 'connecting' ? 'starting' : 'stopped'} /><span>{device?.name}</span></p></>}{recovery ? <p className="device-recovery-description">{local ? '这台电脑的后台没起来。' : '那台的后台没在跑。这台设备本身连得上。'}这台设备的小机现在都用不了，等后台起来会接着原来的会话。</p> : (!mobileView || !connected || deviceConnection(device).extra) && <DeviceConnectionStatus device={device} onRetry={onRetryDevice} expanded />}<RemoteBackendInstall device={device} client={client} bridge={client.bridge} mobileView={mobileView} onOpenTerminal={onOpenTerminal} onOpenSettings={onOpenSettings} />{linked && <p className="device-note">终端、登录设置、常驻服务：回那台电脑上做。</p>}{!mobileView && !device?.install?.progress && access?.restartBackend.allowed !== false && <div className="device-backend-actions"><Button disabled={!backendAvailable || restarting || !client.bridge?.restartBackend} onClick={requestRestart}>{restarting ? '正在重启…' : '重启后台'}</Button>{(remote || state.device?.kind === 'local') && <Button disabled={!active || !visible || deviceTerminalOffline(state.device) || !onOpenTerminal} onClick={() => { if (current.current.active && current.current.visible && !deviceTerminalOffline(client.device())) onOpenTerminal?.(); }}>{recovery && remote ? '开个终端自己看' : '终端'}</Button>}</div>}</section>;
  const tabbed = !mobileView && !recovery, usageDetailCoversPage = usageDetail && !tabbed;
  const resourceSection = <DeviceResources client={client} connected={connected && !usageDetailCoversPage} revision={state.revision} supported={capabilities.includes('device-resources')} prerequisitesSupported={capabilities.includes('device-prerequisites')} />;
  const logSection = <section className="device-section device-log-section" aria-labelledby={`${client.deviceId}-logs-heading`}><h2 id={`${client.deviceId}-logs-heading`}>日志</h2>{mobileView && <p className="device-note">可以看家和已直连设备的日志，上面选哪台就看哪台</p>}<DeviceLogs client={client} enabled={connected && !usageDetailCoversPage && capabilities.includes('logs')} revision={state.revision} agents={agents} workspaces={workspaces} message={logMessage} /></section>;
  const usageSection = <DeviceUsage mobile={!!mobileView} client={client} agents={agents} connected={connected} health={state.health} revision={state.revision} visible={active && visible} detail={usageDetail} onDetail={openUsageDetail} />;
  return <div ref={page} className="device-page" hidden={!visible} onWheel={stopFollow} onPointerDown={stopFollow} onKeyDown={stopFollow} onScroll={followScroll} aria-label={`${state.device?.name || '设备'}的状态`}>
    {tabbed ? <>
      {linkedNote}
      <TabList className="device-tabs" aria-label="设备页分类">{[['overview', '概况'], ...(access?.login.allowed !== false ? [['login', '模型登录']] : []), ['logs', '日志'], ['usage', '用量']].map(([id, label]) => <Button key={id} id={`${client.deviceId}-device-tab-${id}`} variant="tab" aria-selected={tab === id} aria-controls={`${client.deviceId}-device-panel-${id}`} tabIndex={tab === id ? 0 : -1} onClick={() => setTab(id)}>{label}</Button>)}</TabList>
      <div {...tabPanel(`${client.deviceId}-device`, 'overview', tab)}>{backendSection}<DeviceArchiveMove bridge={client.bridge} deviceId={client.deviceId} onOpenCopy={onOpenCopy} />{resourceSection}{access?.services.allowed !== false && capabilities.includes('resident-services') && <ResidentServices client={client} connected={connected} revision={state.revision} />}</div>
      {access?.login.allowed !== false && <div {...tabPanel(`${client.deviceId}-device`, 'login', tab)}><DeviceKeys client={client} magpieVisible={local && active && visible && !usageDetailCoversPage} onOpenLink={onOpenLink} agents={agents} connected={connected} capabilities={capabilities} health={state.health} revision={keyRevision} actionOpen={providerActionOpen} onSwap={setSwapTarget} onEdit={setEditTarget} onDelete={providerDelete.open} /></div>}
      <div {...tabPanel(`${client.deviceId}-device`, 'logs', tab)}>{logSection}</div>
      <div {...tabPanel(`${client.deviceId}-device`, 'usage', tab)}>{usageSection}</div>
    </> : <>
    <div hidden={usageDetail && !recovery}>
    {linkedNote}
    {(!mobileView || mobileView === 'device') && backendSection}
    {!recovery && mobileView === 'device' && resourceSection}
    {recovery && <BackendRecovery client={client} agents={agents} refresh={tailRefresh} />}
    {!recovery && mobileView === 'device' && <section className="device-section" aria-label="小机状态">{!connected ? <p className="device-note">{waiting}</p> : !state.health ? <LoadingState>正在读后台状态…</LoadingState> : <DeviceAgents agents={agents} sideWindows={sideWindows} workspaces={workspaces} detailed={capabilities.includes('agent-status-detail')} now={now} canRestart={canRestart} rooms={rooms} pending={pending} onAction={requestAction} mobile renderMobileControls={renderMobileControls} />}</section>}
    {!recovery && mobileView === 'logs' && logSection}
    {recovery && <p className="device-note device-recovery-footnote">{local ? '这台电脑的后台没起来，也能在这里看失败原因和日志，不靠后台。这一页上的重启就是现在菜单里那个。' : '后台自己挂了的时候，这一页照样打得开：重启和那几十行日志走的是你那条 ssh，不靠后台。'}</p>}
    </div>
    {!recovery && mobileView === 'usage' && usageSection}
    </>}
    {mobileView === 'device' && <nav className="mobile-device-links" aria-label="设备相关页面"><Button variant="ghost" className="mobile-device-logs" onClick={() => onSelect?.('logs')}>日志</Button><Button variant="ghost" className="mobile-device-usage" onClick={() => onSelect?.('usage')}>用量</Button></nav>}
    {confirmAction && confirmAgent && connected && mobileView === 'device' && <AgentConfirmDialog name={confirmAgent.displayName || confirmAction.id} agent={confirmAgent} action={confirmAction.action} onClose={closeAction} onConfirm={confirmAgentAction} />}
    {confirmRestart && connected && <RestartBackendDialog name={state.device?.name} agents={agents} onConfirm={restartBackend} onClose={() => setConfirmRestart(false)} />}
    {swapTarget && <DeviceKeyDialog client={client} deviceName={state.device?.name || ''} row={swapTarget} onClose={() => setSwapTarget(null)} onSwapped={refreshKeys} />}
    {editTarget && <DeviceProviderDialog client={client} deviceName={state.device?.name || ''} row={editTarget} onClose={() => setEditTarget(null)} onSaved={refreshKeys} />}
    {providerDelete.target && <DeviceProviderDeleteDialog row={providerDelete.target.row} {...providerDelete.dialog} onChangeBrain={onChangeBrain} />}
  </div>;
}
