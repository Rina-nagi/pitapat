import React from 'react';
import { PencilSimpleIcon } from '@phosphor-icons/react/dist/csr/PencilSimple';
import Button from './Button.jsx';
import IconButton from './IconButton.jsx';
import Switch from './Switch.jsx';
import Tooltip from './Tooltip.jsx';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import { AUTH_STATES, statusLabel, workspaceNames } from './externalMcpStatus.js';
import { pairKind } from './externalMcpForm.js';

function Way({ entry }) {
  const target = entry.type === 'url' ? entry.url : [entry.command, ...(entry.args || [])].join(' ');
  const filled = (entry[pairKind(entry.type)] || []).filter(item => item.filled).map(item => item.name);
  return <p className="mcp-way">{entry.type === 'url' ? '网址' : '启动命令'} <code>{target}</code>{filled.length > 0 && ` · ${filled.join('、')} 已填`}</p>;
}

function Authorization({ entry, after, canAuthorize, busy, disabled, onAuthorize, onCancel }) {
  const { state, reason } = entry.status;
  if (!canAuthorize) return <p className="mcp-way">服务器上不能在浏览器中授权，可以改填请求头。</p>;
  if (state === 'auth_pending') return <div className="mcp-item-auth"><LoadingState>请在浏览器中完成授权…</LoadingState><Button size="compact" disabled={busy || disabled} onClick={() => onCancel(entry)}>取消</Button></div>;
  const again = state === 'auth_invalid' || after === 'retry';
  return <>
    {again && reason && <ErrorState>{reason}</ErrorState>}
    <div className="mcp-item-auth"><Button busy={busy} disabled={busy || disabled} onClick={() => onAuthorize(entry)}>{again ? '重新授权' : '在浏览器中授权'}</Button></div>
  </>;
}

function Below({ entry, after, ...auth }) {
  if (!entry.enabled) return null;
  const { known } = statusLabel(entry), { state, reason } = entry.status || {};
  if (AUTH_STATES.has(state)) return <Authorization entry={entry} after={after} {...auth} />;
  if (state === 'failed' && reason) return <ErrorState>{reason}</ErrorState>;
  if (!known && reason) return <p className="mcp-way">{reason}</p>;
  return state === 'connected' && after === 'authorized' ? <p className="settings-save-note" role="status">已授权。</p> : null;
}

export default function ExternalMcpItem({ entry, workspaces, after, error, disabled, busy, canAuthorize, onToggle, onEdit, onAuthorize, onCancel }) {
  const status = statusLabel(entry), names = workspaceNames(entry.workspaceIds, workspaces);
  return <li className="mcp-item" data-off={entry.enabled ? undefined : ''}>
    <div className="mcp-item-main">
      <div className="mcp-item-title"><h3>{entry.name}</h3><span className="mcp-status" data-state={status.tone}>{status.text}</span></div>
      <Way entry={entry} />
      <p className="mcp-way">工作区：{names.length ? names.join('、') : '无'}</p>
      <Below entry={entry} after={after} canAuthorize={canAuthorize} busy={busy} disabled={disabled} onAuthorize={onAuthorize} onCancel={onCancel} />
      {error && <ErrorState>{error}</ErrorState>}
    </div>
    <div className="mcp-item-actions">
      <span>启用</span>
      <Switch aria-label={`启用 ${entry.name}`} aria-checked={entry.enabled} disabled={disabled || busy} onClick={() => onToggle(entry, !entry.enabled)} />
      <Tooltip text="编辑"><IconButton size="compact" aria-label={`编辑 ${entry.name}`} disabled={disabled} onClick={() => onEdit(entry)}><PencilSimpleIcon size={16} aria-hidden="true" /></IconButton></Tooltip>
    </div>
  </li>;
}
