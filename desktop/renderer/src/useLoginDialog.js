import { useEffect, useState } from 'react';
import { canLogin } from './loginTransport.js';
import { windowWorkspace } from './sideWindows.js';
import { loginCopy } from './login-text.js';

export default function useLoginDialog({ client, crew, ready, workspaceId, request, notice, onConsumed, onRequestLogin, onRemoved, onOpen }) {
  const [target, setTarget] = useState(null);
  const open = (workspace, skipDevice) => { onOpen?.(); setTarget({ kind: 'Login', workspace, window: '', skipDevice }); };
  useEffect(() => { if (request) { open('', true); onConsumed?.(client.deviceId, request); } }, [request]);
  useEffect(() => { if (notice) crew.setNotice(notice.text); }, [notice]);
  const changeBrain = windowId => {
    const workspace = windowWorkspace(crew.workspaces, crew.sideWindows, windowId);
    if (!ready || !canLogin(client.device()) || crew.agents[windowId]?.transport !== 'local' || !workspace) {
      crew.setNotice('这个窗口现在不能换模型。');
      return;
    }
    onOpen?.(); setTarget({ kind: 'Login', workspace: workspace.id, window: windowId, skipDevice: true });
  };
  const relogin = id => {
    if (!canLogin(client.device()) || !crew.agents[id]?.login?.needed) return;
    onOpen?.(); setTarget({ kind: 'Relogin', workspace: '', window: id, skipDevice: true });
  };
  const close = () => setTarget(null);
  const dialog = target && {
    sides: crew.sideWindows, skipDevice: target.skipDevice, reloginWindowId: target.kind === 'Relogin' ? target.window : '', selectedWindowId: target.window, selectedWorkspaceId: target.workspace || workspaceId,
    onSelectDevice: id => { if (onRequestLogin(id)) close(); else crew.setNotice(loginCopy.deviceLost); },
    onRemoved: () => { close(); onRemoved?.(loginCopy.removed); }, onClose: close,
  };
  return { dialog, open, changeBrain, relogin, close };
}
