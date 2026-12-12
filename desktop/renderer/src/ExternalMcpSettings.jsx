import React, { useState } from 'react';
import Button from './Button.jsx';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import ExternalMcpItem from './ExternalMcpItem.jsx';
import ExternalMcpDialog from './ExternalMcpDialog.jsx';
import useExternalMcpList from './useExternalMcpList.js';
import { writeFailure } from './externalMcpForm.js';
import './mcp-settings.css';

const path = (entry, tail = '') => `/api/mcp/external/${encodeURIComponent(entry.id)}${tail}`;
const authFailure = error => error?.reason || (typeof error?.status === 'number' ? '没能开始授权，请重试。' : '连不上后台，请检查连接后重试。');

export default function ExternalMcpSettings({ client, workspaces, disabled }) {
  const list = useExternalMcpList(client, { noticeImport: true });
  const [dialog, setDialog] = useState(null), [notice, setNotice] = useState('');
  const canAuthorize = client.device()?.kind === 'local' && !!client.bridge?.openMcpAuthorization;
  const finish = (entries, text) => { list.replace(entries); setNotice(text); setDialog(null); };
  const toggle = (entry, enabled) => list.act(entry.id, () => client.api(path(entry, '/enabled'), { method: 'PUT', body: { enabled } }), writeFailure);
  const authorize = entry => { list.forget(entry.id); return list.act(entry.id, async () => {
    const { url } = await client.api(path(entry, '/authorization'), { method: 'POST', body: {} });
    const opened = await client.bridge.openMcpAuthorization(entry.id, url);
    list.read();
    if (!opened?.ok) throw Object.assign(new Error('open_failed'), { reason: opened?.error?.message || '没能打开浏览器。' });
  }, authFailure); };
  const cancel = entry => list.act(entry.id, async () => { await client.api(path(entry, '/authorization'), { method: 'DELETE' }); list.read(); }, authFailure);
  return <section className="settings-section" aria-labelledby="settings-mcp-title">
    <div className="settings-section-heading"><h2 id="settings-mcp-title">MCP</h2>{list.entries && <Button size="compact" disabled={disabled} onClick={() => { setNotice(''); setDialog({}); }}>添加</Button>}</div>
    {list.imported && <p className="settings-save-note" role="status">已从 Claude Code 导入 {list.imported} 个。</p>}
    {notice && <p className="settings-save-note" role="status">{notice}</p>}
    {list.loading && <LoadingState>正在读取…</LoadingState>}
    {list.error && !list.entries && <><ErrorState>{list.error}</ErrorState><Button onClick={list.retry}>重试</Button></>}
    {list.entries?.length === 0 && <EmptyState>还没有添加 MCP。</EmptyState>}
    {list.entries?.length > 0 && <ul className="mcp-list">{list.entries.map(entry => <ExternalMcpItem key={entry.id} entry={entry} workspaces={workspaces} after={list.after[entry.id]} error={list.errors[entry.id]} busy={list.busy(entry.id)} disabled={disabled} canAuthorize={canAuthorize}
      onToggle={toggle} onEdit={item => { setNotice(''); setDialog({ entry: item }); }} onAuthorize={authorize} onCancel={cancel} />)}</ul>}
    {dialog && <ExternalMcpDialog client={client} entry={dialog.entry} entries={list.entries} workspaces={workspaces}
      onSaved={(entries, name) => finish(entries, `已保存「${name}」。`)} onDeleted={(entries, name) => finish(entries, `已删除「${name}」。`)} onClose={() => setDialog(null)} />}
  </section>;
}
