import React, { useEffect, useRef, useState } from 'react';
import { LoadingState, ErrorState } from './StatusMessage.jsx';
import Field from './Field.jsx';
import Button from './Button.jsx';
import { EditableAvatar, EditableName } from './EditableIdentity.jsx';
import { avatarFor } from './avatars.js';
import { createHubSettingsReader, emptyHub } from './globalSettingsReads.js';
import { createAppUpdateReader, emptyAppUpdate } from './appUpdateReader.js';
import { mainAgentProblemText, windowName } from './board/board-main-agent.js';
import ArchivedWorkspaces from './ArchivedWorkspaces.jsx';
import MainAgentSettings from './MainAgentSettings.jsx';
import AppLoginSettings from './AppLoginSettings.jsx';
import PrimaryDeviceNotice from './PrimaryDeviceNotice.jsx';
import DeliveryFlowSettings from './DeliveryFlowSettings.jsx';
import VoiceSettings from './VoiceSettings.jsx';
import ConfirmDialog from './ConfirmDialog.jsx';
import { useSubmit } from './useSubmit.js';
import './settings-page.css';

function appUpdateNote(update) {
  if (!update) return '';
  if (update.supported !== true) return '从源码运行，不自动更新';
  if (update.error) return `检查失败：${update.error}`;
  return {
    checking: '正在检查…',
    latest: '已是最新',
    downloading: `发现 ${update.version}，正在下载…`,
    ready: `${update.version} 已下好，没在干活时会问你重启`,
    error: `检查失败：${update.error}`,
  }[update.state] ?? '';
}

export default function GlobalSettingsPage({ api, bridge, localClient, onLink, devices, workspaces, agents, crew, homeEnabled, disabled, mcp, navigation }) {
  const [loginItem, setLoginItem] = useState(null);
  const localDevice = devices?.find(device => device.kind === 'local');
  const version = localDevice?.state === 'ready' ? localDevice.version : null;
  const [{ hub, hubError }, setHubView] = useState(emptyHub), [hubPending, setHubPending] = useState(false), [hubTarget, setHubTarget] = useState(null);
  const hubOwner = useRef(null);
  const [{ update: appUpdate, updateError }, setAppUpdateView] = useState(emptyAppUpdate);
  const appUpdateOwner = useRef(null);
  const appUpdateSubmit = useSubmit({ errorText: () => '没检查成，请再试一次。' });
  const checkAppUpdate = () => appUpdateSubmit.run(() => appUpdateOwner.current?.check());
  useEffect(() => {
    const reader = createAppUpdateReader(bridge);
    appUpdateOwner.current = reader;
    setAppUpdateView(reader.snapshot()); reader.subscribe(setAppUpdateView);
    reader.read();
    return () => { reader.dispose(); appUpdateOwner.current = null; };
  }, [bridge]);
  const updateNote = appUpdateSubmit.error || updateError || appUpdateNote(appUpdate);
  const readHub = () => hubOwner.current?.reader.read();
  useEffect(() => {
    const reader = createHubSettingsReader(bridge);
    hubOwner.current = { reader, writing: false };
    setHubView(reader.snapshot()); reader.subscribe(setHubView);
    setHubPending(false); setHubTarget(null);
    reader.read();
    return () => { reader.dispose(); hubOwner.current = null; };
  }, [bridge]);
  const hubDisabled = !hub || !!hub.locked || hub.busy || hubPending;
  const hubDeviceName = id => id === 'local' ? '这台电脑' : devices.find(device => device.id === id)?.name || id;
  const changeHub = event => {
    if (hubDisabled || hubOwner.current.writing || event.target.value === (hub.homeDeviceId ?? '')) return;
    setHubTarget({ deviceId: event.target.value || null });
  };
  const writeHub = async retry => {
    const owner = hubOwner.current;
    if (hubDisabled || owner.writing || (!retry && !hubTarget)) return;
    owner.writing = true; setHubPending(true); owner.reader.error('');
    const target = hubTarget?.deviceId;
    setHubTarget(null);
    try {
      const reply = await (retry ? bridge.retryHub() : bridge.setHub(target));
      if (reply.ok) owner.reader.receive(reply.value);
      else owner.reader.error(reply.error.message);
    } catch (error) {
      owner.reader.error(error.message);
    } finally {
      owner.writing = false;
      if (hubOwner.current === owner) setHubPending(false);
    }
  };
  const [syncConfirm, setSyncConfirm] = useState(false);
  const { pending: syncBusy, error: syncError, setError: setSyncError, run: runSync } = useSubmit({ errorText: failure => failure.message });
  const saveSync = synced => runSync(() => crew.setProfileSync(synced), { onSuccess: () => setSyncConfirm(false) });
  return <div className="global-settings-page">
    <h1>全局设置</h1>
    <section className="settings-section" aria-labelledby="settings-profile-title"><h2 id="settings-profile-title">我的资料</h2>
      <div className="settings-avatar-row"><EditableAvatar src={crew.profile.avatar || avatarFor(null, 'user')} name={crew.profile.name} onSave={crew.saveProfileAvatar} /><div><p>我的名字</p><EditableName name={crew.profile.name} displayName={crew.profile.name} onSave={crew.saveProfileName} /></div></div>
      <label className="settings-note settings-profile-sync"><input type="checkbox" checked={crew.profileSynced === true} disabled={syncBusy || typeof crew.profileSynced !== 'boolean'} onChange={event => { if (event.target.checked) { setSyncError(''); setSyncConfirm(true); } else saveSync(false); }} />与侧栏顶上的头像和名字同步</label>
      {crew.profileSyncError && <ErrorState>{crew.profileSyncError.message}</ErrorState>}
      {syncError && !syncConfirm && <ErrorState>{syncError}</ErrorState>}
      {syncConfirm && <ConfirmDialog title="同步侧栏资料？" titleId="profile-sync-title" aria-describedby="profile-sync-description" confirmLabel={syncBusy ? '正在同步…' : '确认同步'} confirmDisabled={syncBusy} cancelDisabled={syncBusy} onConfirm={() => saveSync(true)} onCloseRequest={() => { if (!syncBusy) { setSyncConfirm(false); setSyncError(''); } }}>
        <p id="profile-sync-description">侧栏顶上的头像和名字会换成“我的资料”，侧栏现在那份资料不再保留。</p>
        {syncError && <ErrorState>{syncError}</ErrorState>}
      </ConfirmDialog>}
    </section>
    <AppLoginSettings bridge={localClient?.bridge} onRead={setLoginItem} />
    <section className="settings-section" aria-labelledby="settings-hub-title"><h2 id="settings-hub-title">中枢</h2>
      {!bridge?.getHub ? (homeEnabled === undefined ? <LoadingState>正在读取中枢信息…</LoadingState> : <p>{homeEnabled ? '服务器' : '这台电脑'}</p>) : <>
        {!hub && !hubError && <LoadingState>正在读取中枢信息…</LoadingState>}
        {hub && <>
          <Field as="select" id="settings-hub" label="主设备" value={hub.homeDeviceId ?? ''} disabled={hubDisabled} onChange={changeHub}>
            <option value="">不设（每台各用各的）</option>
            {hub.homeDeviceId && !devices.some(device => device.id === hub.homeDeviceId) && <option value={hub.homeDeviceId} disabled>{hubDeviceName(hub.homeDeviceId)}（已不在列表里）</option>}
            {devices.map(device => <option key={device.id} value={device.id}>{hubDeviceName(device.id)}</option>)}
          </Field>
          {hub.locked && <p className="settings-note">{hub.locked.message}</p>}
          {(hub.busy || hubPending) && <LoadingState>正在切换…</LoadingState>}
          {!hub.locked && hub.devices.length > 0 && <ul className="settings-hub-devices">{hub.devices.map(device => <li className="settings-hub-device" key={device.deviceId}>
            <div className="settings-hub-device-state"><span>{hubDeviceName(device.deviceId)}</span><span>{device.state === 'home' ? '主设备' : device.state === 'joining' ? '正在连到主设备…' : device.state === 'connected' ? '已连上主设备' : device.state === 'waiting' ? `正在连主设备${device.message ? `：${device.message}` : ''}` : `${hub.homeDeviceId === null ? '还没收拾好' : '没连上'}：${device.message || ''}`}</span></div>
            {device.route === 'relay' && <p className="settings-note">经这台电脑中转，电脑 App 开着时才连得上</p>}
          </li>)}</ul>}
          {!hub.locked && hub.devices.some(device => device.state === 'failed') && <Button disabled={hubDisabled} onClick={() => writeHub(true)}>重试</Button>}
        </>}
        {hubError && <ErrorState>{hubError}</ErrorState>}
        {!hub && hubError && <Button onClick={readHub}>重新读取</Button>}
        {hubTarget && <ConfirmDialog title="更换主设备？" titleId="settings-hub-confirm-title" aria-describedby="settings-hub-confirm-description" confirmLabel="确认更换" confirmDisabled={hubDisabled} onConfirm={() => writeHub(false)} onCloseRequest={() => setHubTarget(null)}>
          <p id="settings-hub-confirm-description">换主设备会重启这几台的后台，上面正在跑的鼠会被打断。</p>
          <p>改为：{hubTarget.deviceId === null ? '不设（每台各用各的）' : hubDeviceName(hubTarget.deviceId)}</p>
          <p>会重启：{devices.filter(device => device.state === 'ready' && ((hubTarget.deviceId !== null && device.id !== hubTarget.deviceId) || hub.devices.some(row => row.deviceId === device.id && row.role === 'member'))).map(device => hubDeviceName(device.id)).join('、') || '没有已连接的成员设备'}</p>
        </ConfirmDialog>}
      </>}
      <PrimaryDeviceNotice localClient={localClient} devices={devices} hub={hub} loginItem={loginItem} onLink={onLink} />
    </section>
    <MainAgentSettings api={api} workspaces={workspaces} agents={agents} disabled={disabled} problemText={mainAgentProblemText} windowName={windowName} />
    <DeliveryFlowSettings api={api} workspaces={workspaces} disabled={disabled} />
    {mcp}
    <VoiceSettings api={api} disabled={disabled} navigation={navigation} />
    <ArchivedWorkspaces onRead={crew.readWorkspaceArchives} onRestore={crew.restoreWorkspace} disabled={disabled} />
    {version && <p className="settings-note">
      版本 {version}{appUpdate?.supported === true && <>{' '}<Button size="compact" busy={appUpdateSubmit.pending} disabled={appUpdate?.state === 'checking'} onClick={checkAppUpdate}>检查更新</Button></>}
      {updateNote && <span role="status"> {updateNote}</span>}
    </p>}
  </div>;
}
