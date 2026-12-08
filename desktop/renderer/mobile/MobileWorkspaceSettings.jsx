import React from 'react';
import WorkspaceSettingsDialog from '../src/WorkspaceSettingsDialog.jsx';
import { workspaceAvatarFor } from '../src/avatars.js';
import { windowWorkspace, workspaceWindowIds } from '../src/sideWindows.js';
import useDocsSyncConflict from '../src/useDocsSyncConflict.js';
import './mobile-workspace-settings.css';

export default function MobileWorkspaceSettings({ layer, devices, deviceClient, onLeaveWindow }) {
  const { deviceId, fromWindow, client, crew, workspace } = layer.target;
  const conflict = useDocsSyncConflict(client, workspace.id);
  const avatarWindow = workspace.windows.find(id => crew.agents[id]?.transport === 'local');
  const ready = devices.find(device => device.id === deviceId)?.state === 'ready' && crew.transport === 'ready' && crew.projectsReady;
  const archive = async () => {
    await crew.archiveWorkspace(workspace.id);
    if (fromWindow && windowWorkspace([workspace], crew.sideWindows, fromWindow)) onLeaveWindow();
  };
  const revealTab = event => event.target.closest('[role="tab"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  return <div className="mobile-workspace-settings-layer" data-edge-swipe-back onClickCapture={revealTab}><WorkspaceSettingsDialog workspace={workspace} windowNames={Object.fromEntries(Object.entries(crew.agents).map(([id, agent]) => [id, agent.displayName]))} sideDirectory={crew.sideDirectory} client={client} devices={devices} deviceClient={deviceClient}
    overrideWindows={workspaceWindowIds(workspace, crew.sideWindows).filter(id => crew.agents[id]?.workDirOverride).map(id => ({ id, name: crew.agents[id].displayName || id }))} windowId={avatarWindow}
    sideWindowWorkspaces={crew.sideWindowWorkspaces} refreshSideWindows={crew.refreshSideWindows} avatar={crew.avatars[avatarWindow] || workspaceAvatarFor(workspace, crew.agents, crew.sideWindows)} disabled={!ready}
    onSave={input => crew.saveWorkspace(workspace.id, input)} onSaveAvatar={avatarWindow ? blob => crew.saveWorkspaceAvatar(workspace.id, blob) : undefined}
    hasNonLocalWindows={workspace.windows.some(id => crew.agents[id] && crew.agents[id].transport !== 'local')} onArchive={archive} onClose={layer.close}
    backLabel="返回" tabOrientation="horizontal" environmentNote="环境变量在电脑上改" removedFrom="「小机」列表里" leaveRef={layer.leave}
    docsNotice={conflict && <p className="mobile-docs-conflict" role="status">两台设备的说明书不一致，请到电脑上处理。</p>} /></div>;
}
