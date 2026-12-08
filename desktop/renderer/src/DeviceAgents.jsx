import React from 'react';
import { Status } from './Conversation.jsx';
import { agentGroups } from './deviceStatus.js';
import Button from './Button.jsx';
import { EmptyState } from './StatusMessage.jsx';
import Tooltip from './Tooltip.jsx';

const labels = { abort: '停下这一轮', restart: '重启', wake: '现在叫起来' };

export default function DeviceAgents({ agents, sideWindows, workspaces, detailed, now, canRestart = false, rooms = {}, pending = new Set(), onAction, onOpenWindow, mobile = false, renderMobileControls }) {
  const rows = agentGroups({ agents, sideWindows, workspaces, detailed, now, canRestart, rooms, pending }).flatMap(group => group.items);
  const content = rows.map(({ id, agent, room, workspace, name, presentation, status, actions, locked }) => {
    const identity = <>{presentation.name}{presentation.thread && <small className="device-agent-thread">{presentation.thread}</small>}</>;
    const indicator = <span className="device-agent-status"><Status status={status.status} /><span>{status.text}</span></span>;
    const controls = <><div>{!mobile && onOpenWindow && <Button size="compact" onClick={() => onOpenWindow(id)}>私聊</Button>}{actions.map(({ action, disabled }) => <Button key={action} size="compact" type="button" disabled={disabled} onClick={() => onAction(id, action)}>{labels[action]}</Button>)}</div>{locked && actions.some(({ action }) => action !== 'abort') && <p className="device-note">正在洗脸 / 换会话，完了再点</p>}</>;
    return mobile ? <article className="mobile-agent-card" key={id} data-agent={id}><Tooltip><h3 aria-label={name}>{onOpenWindow ? <Button variant="ghost" size="compact" className="device-agent-open" onClick={() => onOpenWindow(id)}>{identity}</Button> : identity}</h3></Tooltip>{indicator}{renderMobileControls ? renderMobileControls({ id, agent, room, actions, onAction }) : onAction && <div className="device-actions">{controls}</div>}</article> : <tr key={id} data-agent={id}><th scope="row" aria-label={name}><Tooltip text={name}><span>{identity}</span></Tooltip></th><td>{workspace}</td><td>{indicator}</td><td className="device-duration">{status.elapsed}</td>{onAction && <td className="device-actions">{controls}</td>}</tr>;
  });
  return <>{!detailed && <p className="device-note">这台的后台版本旧，只看得到忙不忙</p>}{!rows.length ? <EmptyState>还没有小机</EmptyState> : mobile ? <div className="mobile-agent-cards">{content}</div> : <div className="device-table-scroll"><table className="device-agents"><thead><tr>{['谁', '在哪个工位', '现在', '这一轮多久了'].map(label => <th key={label} scope="col">{label}</th>)}{onAction && <th scope="col" aria-label="操作" />}</tr></thead><tbody>{content}</tbody></table></div>}</>;
}
