import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import WorkspaceSettingsDialog from '../src/WorkspaceSettingsDialog.jsx';
import { createDeviceClient } from '../src/deviceClient.js';
import '../src/theme.css';
import '../src/typography.css';
import '../src/style.css';

window.docsStorageBefore = { local: localStorage.length, session: sessionStorage.length };
const root = createRoot(document.getElementById('root'));
const keys = ['system', 'user', 'base', 'mainAgent', 'claude', 'agents'];
const local = { id: 'local', kind: 'local', name: '这台电脑', state: 'ready' };
const remote = { id: 'remote', kind: 'ssh', name: '远端设备', state: 'ready' };
let serial = 0;
function Scene({ workspace, client, devices, deviceClient }) {
  const [open, setOpen] = useState(true);
  return <main className="settings-section"><h1>工作区设置</h1>{open && <WorkspaceSettingsDialog workspace={workspace} client={client} devices={devices} deviceClient={deviceClient} overrideWindows={[{ id: 'other-directory', name: '另设目录的窗口' }]} sideWindowWorkspaces={[]} onSave={async () => { window.docsFixture.nameSaves++; }} onArchive={async () => { window.docsFixture.archives++; }} onClose={() => setOpen(false)} />}</main>;
}
window.docsBoot = options => {
  const calls = [], state = { docs: Object.fromEntries(keys.map(key => [key, { key, state: 'missing', bytes: 0, symlink: false }])), baseSource: 'app', mainAgentSource: 'app', mainAgentInclude: true, mainAgent: options.name === 'not-main' ? { workspace: 'studio', name: '工作室' } : { workspace: options.workspaceId || 'desk', name: '示例工作区' } };
  if (options.name === 'filled') { state.baseSource = 'workspace'; for (const key of keys) state.docs[key] = { key, state: 'ready', bytes: 128, symlink: false }; state.docs.claude.pointer = true; }
  if (options.name === 'exceptions') { state.docs.system = { key: 'system', state: 'ready', bytes: 50, symlink: true }; state.docs.user = { key: 'user', state: 'too_large', bytes: 262149, tooLarge: true }; state.docs.agents = { key: 'agents', state: 'unreadable', bytes: 50, readable: false }; }
  const contents = Object.fromEntries(keys.map(key => [key, options.name === 'filled' ? `# ${key}\n\n已有说明书正文` : '']));
  const files = id => ({ locations: async () => [{ id: 'workspace:desk', kind: 'workspace', name: '我的工作区' }], directory: async () => ({ entries: [{ kind: 'directory', name: 'notes' }, { kind: 'file', name: id === 'local' ? 'personality.md' : 'workbook.md', size: 128 }, { kind: 'file', name: 'rules.md', size: 64 }] }), file: async () => ({ type: 'text', content: '# 示例说明书\n\n不覆盖原文件', truncated: false }) });
  let client, deviceClient, devices;
  if (options.connection) {
    devices = [local];
    const source = { devices: () => devices, connection: async () => options.connection, subscribe: () => () => {}, localBridge: () => null };
    client = createDeviceClient(source, 'local', (url, config) => { calls.push({ route: new URL(url).pathname, method: config.method || 'GET' }); return fetch(url, config); });
    deviceClient = () => client;
  } else {
    devices = [local, remote, { id: 'offline', kind: 'ssh', name: '离线设备', state: 'error', reason: 'dropped' }];
    const api = async (route, options) => {
      calls.push({ route, method: options?.method || 'GET' });
      if (route.endsWith('/docs')) return structuredClone(state);
      const key = route.split('/').at(-1).split('?')[0];
      if (key === 'mainAgentInclude') { state.mainAgentInclude = options.body.include; return { include: state.mainAgentInclude }; }
      if (route.includes('?source=app')) return { content: '# cc自带提示词\n\n## 做事\n\n先读再改，拿不准就说拿不准。\n\n## 用工具\n\n遵守权限和项目边界。\n\n## 交付\n\n验过再说做完。' };
      if (!options) return { content: contents[key] };
      contents[key] = options.method === 'DELETE' ? '' : options.body.content;
      state.docs[key] = { key, state: contents[key] ? 'ready' : 'missing', bytes: new TextEncoder().encode(contents[key]).length };
      if (key === 'base' || key === 'mainAgent') state[`${key}Source`] = contents[key] ? 'workspace' : 'app';
      return { backedUp: null, deleted: false };
    };
    client = { device: () => local, api, fileService: files('local') };
    const remoteClient = { device: () => remote, api, fileService: files('remote') };
    deviceClient = id => id === 'local' ? client : remoteClient;
  }
  const workspace = { id: options.workspaceId || 'desk', displayName: '示例工作区', mouseName: '小机', windows: [] };
  window.docsFixture = { calls, nameSaves: 0, archives: 0, client, mount: () => root.render(<Scene key={++serial} workspace={workspace} client={client} devices={devices} deviceClient={deviceClient} />) };
  window.docsFixture.mount();
};
