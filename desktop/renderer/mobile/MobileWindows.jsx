import React, { useId, useState } from 'react';
import { CaretDownIcon } from '@phosphor-icons/react/dist/csr/CaretDown';
import { avatarFor } from '../src/avatars.js';
import { Status } from '../src/Conversation.jsx';
import { statusText, windowStatus } from '../src/windowStatus.js';
import { windowIssueLabels } from '../src/humanReviewHoldLabel.js';
import { sideWindowPresentation } from '../src/sideWindowPresentation.js';
import { collectedCount, workspaceWindowGroups } from '../src/sideWindows.js';
import CollectedSideWindows from '../src/CollectedSideWindows.jsx';
import CollectedSidePages from '../src/CollectedSidePages.jsx';
import Button from '../src/Button.jsx';
import IconButton from '../src/IconButton.jsx';
import Icon from '../src/Icon.jsx';
import { EmptyState } from '../src/StatusMessage.jsx';
import Tooltip from '../src/Tooltip.jsx';

function DeviceFold({ title, online, offline, detail, children }) {
  const [collapsed, setCollapsed] = useState(false), contentId = useId();
  return <section className="mobile-windows" aria-label="小机列表"><h2><Button variant="ghost" type="button" className="mobile-device-fold" aria-expanded={!collapsed} aria-controls={contentId} onClick={() => setCollapsed(value => !value)}><Status status={online ? 'idle' : 'offline'} /><span>{title || 'desktop'}</span>{offline && (detail ? <small className="mobile-device-detail">连不上，{detail}</small> : <small>连不上</small>)}<CaretDownIcon size={14} weight="light" aria-hidden="true" /></Button></h2>
    <div id={contentId} hidden={collapsed}>{children}</div>
  </section>;
}

export default function MobileWindows({ crew, connected, onSelect, onWorkspaceSettings, groups, title, offline, detail, deviceId }) {
  if (groups) return <div className="mobile-device-windows">{groups.map(group => <section key={group.device.id} data-phone-device={group.device.id}><MobileWindows crew={group.crew} connected={group.fallback ? connected : group.connected} title={group.device.name} offline={!group.connected} detail={group.device.detail} deviceId={group.device.id} onSelect={id => onSelect(id, group.fallback ? 'home' : group.device.id)} onWorkspaceSettings={group.fallback ? undefined : id => onWorkspaceSettings(group.device.id, id)} /></section>)}</div>;
  const remote = Object.entries(crew.agents).filter(([, agent]) => agent.residence);
  const devices = new Map();
  for (const [id, agent] of remote) {
    const { device, name, mouse } = agent.residence;
    if (!devices.has(device)) devices.set(device, { name, mice: new Map() });
    const mice = devices.get(device).mice;
    if (!mice.has(mouse)) mice.set(mouse, []);
    mice.get(mouse).push(id);
  }
  const sides = [...(crew.sideWindows || []), ...remote.filter(([, agent]) => agent.residence.kind === 'side').map(([id, agent]) => ({
    id, mouseName: remote.find(([, main]) => main.residence.device === agent.residence.device && main.residence.mouse === agent.residence.mouse && main.residence.kind === 'main')?.[1].displayName || agent.displayName || id,
    side: { parentThread: agent.residence.thread, collected: agent.residence.collected },
  }))];
  const renderWindow = ({ id }) => {
    const agent = crew.agents[id], room = crew.rooms[id];
    const state = agent.residence ? connected && agent.online ? 'idle' : 'offline' : windowStatus(agent, room, connected);
    const name = agent.displayName || id;
    const issueLabels = windowIssueLabels(agent.humanReviewHold, state === 'model-error' ? null : agent.modelFailure);
    const presentation = sideWindowPresentation(agent.residence ? sides : crew.sideWindows, { id, name });
    const waiting = Object.values(room?.approvals || {}).filter(request => !request.decision).length;
    return <Tooltip key={id} text={name}><Button variant="ghost" className="mobile-window" data-window={id} aria-label={name} onClick={() => onSelect(id)}>
      <img src={crew.avatars[id] || avatarFor(id, undefined, presentation.name)} alt="" /><span><strong>{presentation.name}</strong>{presentation.thread && <small className="mobile-window-thread">{presentation.thread}</small>}<small><Status status={state || 'unknown'} />{agent.residence ? state === 'offline' ? '掉线' : '在线' : statusText(state)}</small>{issueLabels.map(label => <small className="human-review-hold-label" key={label}>{label}</small>)}</span>
      {waiting > 0 && <span className="mobile-waiting">{waiting} 个待确认</span>}
    </Button></Tooltip>;
  };
  return <DeviceFold title={title} online={connected && !offline} offline={offline} detail={detail}>{crew.workspaces.map(workspace => {
      const windows = workspaceWindowGroups(workspace, crew.agents, crew.sideWindows), collected = collectedCount(crew.sideWindowWorkspaces, workspace.id);
      const name = workspace.displayName || workspace.id;
      return <section key={workspace.id} data-workspace={workspace.id}><div className="mobile-workspace-heading"><h3>{name}</h3>{onWorkspaceSettings && <IconButton className="mobile-workspace-settings" aria-label={`${name} 的工作区设置`} onClick={() => onWorkspaceSettings(workspace.id)}><Icon name="dots" size={22} aria-hidden="true" /></IconButton>}</div>
        {windows.awake.length + collected > 0 ? <div className="mobile-contact-card">{windows.awake.map(renderWindow)}<CollectedSideWindows count={collected}><CollectedSidePages api={crew.api} directory={crew.sideDirectory} workspace={workspace.id} count={collected} agents={crew.agents} sides={crew.sideWindows} renderRow={renderWindow} /></CollectedSideWindows></div> : onWorkspaceSettings && <EmptyState>这个工作区还没有窗口，也可以直接从标题右侧进工作区设置改名字、开陪伴或写说明书。</EmptyState>}
      </section>;
    })}
    {[...devices].map(([device, group]) => {
      const ids = [...group.mice.values()].flatMap(ids => [...ids.filter(id => crew.agents[id].residence.kind === 'main'), ...ids.filter(id => crew.agents[id].residence.kind === 'side')]);
      const windows = workspaceWindowGroups({ id: device, windows: ids }, crew.agents, sides);
      return <section key={device} data-resident-device={device}>{(!deviceId || deviceId === 'home') && <h3>{group.name || '其他设备'}</h3>}
        <div className="mobile-contact-card">{windows.awake.map(renderWindow)}<CollectedSideWindows count={windows.collected.length}>{windows.collected.map(renderWindow)}</CollectedSideWindows></div>
      </section>;
    })}
    {connected && !offline && !Object.keys(crew.agents).length && <EmptyState>{deviceId && deviceId !== 'home' ? '这台还没有小机窗口。' : '家里还没有小机窗口。'}</EmptyState>}
  </DeviceFold>;
}
