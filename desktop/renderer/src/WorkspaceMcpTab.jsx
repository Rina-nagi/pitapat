import React, { useState } from 'react';
import Button from './Button.jsx';
import Switch from './Switch.jsx';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import ExternalMcpDialog from './ExternalMcpDialog.jsx';
import useExternalMcpList from './useExternalMcpList.js';
import { statusLabel } from './externalMcpStatus.js';
import { writeFailure } from './externalMcpForm.js';
import './window-settings.css';
import './mcp-settings.css';


function Row({ entry, workspaceId, busy, error, disabled, onToggle }) {
  const status = statusLabel(entry), on = entry.workspaceIds.includes(workspaceId), labelId = `workspace-mcp-${entry.id}`;
  return <div className="window-setting-row">
    <div><span id={labelId}>{entry.name}</span><p className={status.tone === 'failed' ? 'mcp-row-failed' : undefined}>{status.text}</p>{error && <ErrorState>{error}</ErrorState>}</div>
    <Switch aria-labelledby={labelId} aria-checked={on} disabled={disabled || busy || !entry.enabled} onClick={() => onToggle(entry, !on)} />
  </div>;
}

export default function WorkspaceMcpTab({ client, workspace, workspaces, disabled, onOpenGlobalSettings }) {
  const list = useExternalMcpList(client);
  const [adding, setAdding] = useState(false), [notice, setNotice] = useState('');
  const toggle = (entry, enabled) => list.act(entry.id, () => client.api(`/api/mcp/external/${encodeURIComponent(entry.id)}/workspaces/${encodeURIComponent(workspace.id)}`, { method: 'PUT', body: { enabled } }), writeFailure);
  if (list.loading) return <LoadingState>正在读取…</LoadingState>;
  if (!list.entries) return <><ErrorState>{list.error}</ErrorState><Button onClick={list.retry}>重试</Button></>;
  return <>
    {notice && <p className="settings-save-note" role="status">{notice}</p>}
    {list.entries.length ? list.entries.map(entry => <Row key={entry.id} entry={entry} workspaceId={workspace.id} busy={list.busy(entry.id)} error={list.errors[entry.id]} disabled={disabled} onToggle={toggle} />) : <EmptyState>还没有添加 MCP。</EmptyState>}
    {list.entries.length > 0 && <p className="settings-save-note">终端窗口和其他设备上的窗口不会带上。</p>}
    <div className="mcp-tab-actions"><Button disabled={disabled} onClick={() => { setNotice(''); setAdding(true); }}>添加</Button>{onOpenGlobalSettings && <Button variant="ghost" onClick={onOpenGlobalSettings}>打开全局设置</Button>}</div>
    {adding && <ExternalMcpDialog client={client} entries={list.entries} workspaces={workspaces} here={workspace.id}
      onSaved={(entries, name) => { list.replace(entries); setNotice(`已保存「${name}」。`); setAdding(false); }} onClose={() => setAdding(false)} />}
  </>;
}
