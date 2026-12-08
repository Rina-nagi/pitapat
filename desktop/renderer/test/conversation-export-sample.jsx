import React from 'react';
import { createRoot } from 'react-dom/client';
import WorkspaceSettingsDialog from '../src/WorkspaceSettingsDialog.jsx';
import SessionHistoryDialog from '../src/SessionHistoryDialog.jsx';
import '../src/style.css';
import '../src/settings-page.css';

window.exportInitialStorage = { local: localStorage.length, session: sessionStorage.length };
const connection = await window.mousecrew.connection('local');
const api = async route => {
  const response = await fetch(connection.value.baseUrl + route, { headers: { Authorization: `Bearer ${connection.value.token}` } });
  const result = await response.json();
  if (!response.ok) throw Object.assign(Error(result.error), { code: result.code });
  return result;
};
const client = { api, bridge: window.mousecrew, revision: () => 0 };
const workspace = (await api('/api/workspaces')).workspaces.find(item => item.id === 'desk');
const kind = new URLSearchParams(location.search).get('kind');
createRoot(document.getElementById('root')).render(<main>
  <h1>隔离导出验收 · 合成原话</h1>
  {kind === 'workspace'
    ? <WorkspaceSettingsDialog workspace={workspace} client={client} windowId="one" windowNames={{ one: '测试鼠' }} sideWindowWorkspaces={[]} devices={[]} onSave={async () => {}} onArchive={async () => {}} onClose={() => {}} />
    : <SessionHistoryDialog api={api} windowId="one" runner="claude" running={false} locked={false} exportConversation={window.mousecrew.exportConversation} onSwitch={async () => false} onClose={() => {}} />}
</main>);
