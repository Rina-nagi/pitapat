import React, { useState } from 'react';
import { avatarFor } from '../src/avatars.js';
import { EditableAvatar, EditableName } from '../src/EditableIdentity.jsx';
import MobilePush from './MobilePush.jsx';
import Button from '../src/Button.jsx';
import MainAgentSettings from '../src/MainAgentSettings.jsx';
import ArchivedWorkspaces from '../src/ArchivedWorkspaces.jsx';
import { mainAgentProblemText, windowName } from '../src/board/board-main-agent.js';
import '../src/settings-page.css';
import defaultProfileName from '../../../kit/default-profile-name.json';

export default function MobileSettings({ client, connected, unreachable, profile = {}, devices, onSaveName, onSaveAvatar, crew }) {
  const [help, setHelp] = useState(false);
  const name = profile.name || defaultProfileName;
  const avatar = profile.avatar || avatarFor(null, 'user');
  const readOnly = connected === false;
  return <section className="mobile-page mobile-settings"><div className="mobile-profile"><EditableAvatar src={avatar} name={name} onSave={onSaveAvatar} disabled={readOnly} /><EditableName name={name} displayName={name} onSave={onSaveName} disabled={readOnly} /></div><section><h2>连接到的家</h2><p role="status">家这台 · {connected ? '连着' : unreachable ? '连不上' : '正在重连'}</p><Button variant="disclosure" className="mobile-connection-help" aria-expanded={help} onClick={() => setHelp(value => !value)}>连接帮助</Button>{help && <p>手机要连着 Tailscale，家那台电脑要醒着并开着 Pitapat。连不上时，先在电脑上看看 Pitapat 还开着没有。</p>}</section>{devices && <section><h2>连着的设备</h2>{devices.map(device => <div key={device.id}><strong>{device.name}</strong><p>{device.baseUrl}</p></div>)}</section>}<MobilePush client={client} connected={connected} />
    <MainAgentSettings api={client.api} workspaces={crew.workspaces} agents={crew.agents} disabled={!connected} problemText={mainAgentProblemText} windowName={windowName} />
    <ArchivedWorkspaces onRead={crew.readWorkspaceArchives} onRestore={crew.restoreWorkspace} disabled={!connected} />
    <p>小机的窗口设置在对话页右上角</p></section>;
}
