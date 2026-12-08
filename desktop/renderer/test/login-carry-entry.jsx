import React from 'react';
import { createRoot } from 'react-dom/client';
import LoginDialog from '../src/LoginDialog.jsx';
import LoginFlow from '../src/LoginFlow.js';
import { createLoginTransport } from '../src/loginTransport.js';
import '../src/login.css';

const scene = JSON.parse(new URLSearchParams(location.search).get('scene'));
const name = scene.long ? '示例名字'.repeat(15) : '示例工作区';
const device = { id: 'local', kind: 'local', name: '这台电脑', state: 'ready', capabilities: ['login', 'login-custom-providers'] };
const workspaces = [{ id: 'sample', displayName: name, lockedMouse: name, workDir: '/sample/project', windows: ['sample-window'] }];
const windows = { 'sample-window': { displayName: name, runner: scene.source, claudeAccount: 'primary', launchReady: true, permissions: 'ask', workDir: '/sample/project', workDirOverride: '' } };
const providers = [
  { id: 'claude', name: 'Claude', authTypes: ['oauth'], installed: true, loggedIn: true, accounts: [{ id: 'primary', name: '常用账号', loggedIn: true }, { id: 'secondary', name: '备用账号', loggedIn: true }] },
  { id: 'openai', name: 'OpenAI', authTypes: ['oauth'], installed: true, loggedIn: true, credential: 'oauth' },
  { id: 'kiro', name: 'Kiro', authTypes: ['oauth'], installed: true, loggedIn: true },
];
const requests = [];
let subscriber, serial = 0, snapshot = { active: null, last: null, links: [] };
const emit = event => {
  snapshot = { active: null, last: event, links: [] };
  subscriber?.(event);
};
const client = { deviceId: 'local', revision: () => 0, device: () => device, subscribe: () => () => {}, connection: async () => ({}), bridge: { openDeviceLoginLink: async () => ({ ok: !scene.linkFailure }) }, async api(route, options = {}) {
  requests.push({ route, method: options.method || 'GET', body: options.body });
  if (route === '/api/login/providers') return { pi: { available: true }, providers };
  if (route.startsWith('/api/login/models?')) return { models: [{ id: 'sample-model', name: '示例型号' }] };
  if (route === '/api/login/state') return structuredClone(snapshot);
  if (route === '/api/login') {
    const loginId = `sample-${++serial}`;
    snapshot = { active: { loginId, notifications: [], prompts: [] }, last: null, links: [] };
    return { loginId };
  }
  if (options.method === 'DELETE') { emit({ type: 'login_cancelled', loginId: snapshot.active.loginId }); return { ok: true }; }
  throw Error('Unconfigured sample API: ' + route);
} };
const transport = createLoginTransport(client, options => { subscriber = options.onEvent; options.onEvent({ type: 'login_state', ...snapshot }); return { close() { subscriber = null; } }; });
const flow = new LoginFlow({ client, transport, workspaces, windows, workspaceId: 'sample', windowId: 'sample-window' });
window.loginCarrySample = {
  state: () => flow.snapshot(), requests,
  authorize() {
    const loginId = snapshot.active.loginId;
    const notification = { type: 'auth_url', url: 'https://login.example/authorize' };
    snapshot.active.notifications.push(notification);
    subscriber?.({ type: 'login_notification', loginId, notification });
    subscriber?.({ type: 'login_prompt', loginId, promptId: 'sample-code', prompt: { type: 'manual_code', message: 'Authorization code' } });
    subscriber?.({ type: 'login_prompt_closed', loginId, promptId: 'sample-code' });
  },
  beginSwitch() {
    snapshot.active.phase = 'switching';
    snapshot.active.notifications = [];
    subscriber?.({ type: 'login_state', ...structuredClone(snapshot) });
  },
  reconnect: () => flow.syncState(),
  fail(code) { emit({ type: 'login_error', loginId: snapshot.active.loginId, code: 'window_failed', window: { code, error: 'continuation failed' } }); },
};
window.addEventListener('error', event => { window.loginCarrySample.error = event.message; });
createRoot(document.getElementById('root')).render(<LoginDialog flow={flow} workspaces={workspaces} windows={windows} skipDevice onClose={() => { window.loginCarrySample.closed = true; }} />);
