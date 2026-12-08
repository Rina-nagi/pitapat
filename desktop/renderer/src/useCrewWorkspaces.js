import { useMemo, useState } from 'react';
import { nextCompanionRelays, withCompanionRelays } from './companionWindowState.js';
import { workspaceWindowIds } from './sideWindows.js';

export function useCrewWorkspaces({ api, lifecycle, agents, saveAvatar, sides }) {
  const [workspaces, setWorkspaces] = useState([]), [relays, setRelays] = useState({});
  const shownWorkspaces = useMemo(() => withCompanionRelays(workspaces, relays), [workspaces, relays]);
  const loaded = list => setWorkspaces(list);
  const relayChanged = event => {
    setRelays(current => nextCompanionRelays(current, event));
    if (event?.phase === 'end') lifecycle.current?.loadWorkspaces();
  };
  const windowRemoved = id => setWorkspaces(current => current.map(workspace => ({ ...workspace, windows: workspace.windows.filter(key => key !== id) })));
  async function createWorkspace(input) {
    const { workspace } = await api('/api/workspaces', { method: 'POST', body: input });
    setWorkspaces(current => [...current.filter(item => item.id !== workspace.id), workspace]);
    lifecycle.current?.loadWorkspaces();
    return workspace;
  }
  async function saveWorkspace(id, input) {
    const { workspace } = await api(`/api/workspaces/${encodeURIComponent(id)}`, { method: 'PATCH', body: input });
    setWorkspaces(current => current.map(item => item.id === id ? workspace : item));
    lifecycle.current?.identityChanged();
    return workspace;
  }
  async function saveWorkspaceAvatar(id, blob) {
    const workspace = workspaces.find(item => item.id === id);
    const windowId = workspace?.windows.find(id => agents[id]?.transport === 'local');
    if (!windowId) throw new Error('没有可修改头像的本地窗口。');
    await saveAvatar(windowId, blob);
  }
  async function archiveWorkspace(id) {
    const result = await api(`/api/workspaces/${encodeURIComponent(id)}/archive`, { method: 'POST' });
    const workspace = workspaces.find(item => item.id === id);
    setWorkspaces(current => current.filter(item => item.id !== id));
    for (const windowId of workspace ? workspaceWindowIds(workspace, sides()) : []) lifecycle.current?.removed(windowId);
    lifecycle.current?.identityChanged();
    return result;
  }
  function readWorkspaceArchives(cursor, signal) { return api(`/api/workspace-archives${cursor == null ? '' : `?cursor=${encodeURIComponent(cursor)}`}`, { signal }); }
  async function restoreWorkspace(id) {
    const result = await api(`/api/workspace-archives/${encodeURIComponent(id)}/restore`, { method: 'POST' });
    setWorkspaces(current => [...current.filter(item => item.id !== result.workspace.id), result.workspace]);
    lifecycle.current?.identityChanged();
    return result;
  }
  return { workspaces, shownWorkspaces, loaded, relayChanged, windowRemoved, createWorkspace, saveWorkspace, saveWorkspaceAvatar, archiveWorkspace, readWorkspaceArchives, restoreWorkspace };
}
