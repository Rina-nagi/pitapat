import { controlSampleData } from './control-sample-data.mjs';
import { initialOnboarding, onboardingKey, onboardingProgress } from '../src/onboardingProgress.js';

const scene = new URLSearchParams(location.search).get('scene'), remote = scene.includes('remote'), targetId = remote ? 'remote' : 'local';
const capabilities = ['login', 'login-custom-providers', 'agent-status-detail'];
const devices = [{ id: 'local', kind: 'local', name: '这台电脑', state: 'ready', enabled: true, capabilities }, ...(remote ? [{ id: 'remote', kind: 'ssh', name: '远端服务器', state: 'ready', enabled: true, capabilities }] : [])];
const listeners = new Set(), calls = [], files = new Map();
const data = new Map();
const picks = id => ['notes.md', 'tasks.md'].map(name => ({ name, mode: 'file', path: `/fixture/${id}/companion/${name}`, maxBytes: 9000 }));
const command = { name: '手写命令', mode: 'command', command: ['echo', 'fixture'], maxBytes: 9000, timeoutMs: 500 };
for (const device of devices) {
  const value = controlSampleData('tool-pending');
  const existing = scene !== 'build-new' && device.id === targetId;
  const brain = scene === 'model-none' ? undefined : { runner: 'claude', provider: 'claude', model: 'sonnet', permissions: 'ask', effort: 'high' };
  const workspaces = ['companion', 'frontend'].map(id => ({ id, displayName: id === 'companion' ? 'Companion' : 'Frontend', workDir: `/fixture/${device.id}/${id}`, windows: id === 'companion' && existing ? ['main'] : [], ...(id === 'frontend' ? { brain } : {}) }));
  const agent = { ...value.agents.sample, id: 'main', displayName: '主窗口', workspace: 'companion', transport: 'local', runner: 'claude', modelProvider: 'claude', model: 'sonnet', state: 'unspawned', launchReady: true, capabilities: { ...value.agents.sample.capabilities, wakeItems: true } };
  const room = { ...value.rooms.sample, messages: [], paging: { older: null, reading: false, failed: false }, todo: [], approvals: {}, state: 'idle', activity: null, backgroundTasks: null };
  Object.assign(value, { agents: existing ? { main: agent } : {}, workspaces, rooms: { main: room }, sessions: {}, avatars: {}, profile: { name: '新用户' }, sidebarProfile: { name: '新用户' }, group: [], sideWindows: [], agentsReady: true, notice: '' });
  if (scene === 'settings-side') { value.agents.side = { ...agent, id: 'side', displayName: '副窗口' }; value.rooms.side = { ...room }; value.workspaces[0].windows.push('side'); value.sideWindows = [{ id: 'side', workspace: 'companion', side: { thread: '样张线', collected: false } }]; }
  for (const name of ['saveProfileAvatar', 'saveProfileName', 'saveAvatar', 'saveName', 'refreshOrders', 'setNotice', 'abort', 'loadSessions', 'refreshCrew', 'answerApproval', 'answerMeeting']) value[name] = () => {};
  value.send = (...args) => calls.push([device.id, 'SEND', 'POST', args]); value.listCommands = async () => [];
  files.set(device.id, scene === 'receipt' ? picks(device.id) : scene === 'settings-main' ? [command] : []);
  data.set(device.id, { value, agent });
}
const active = scene.startsWith('build') || ['intro', 'receipt'].includes(scene);
const record = { ...initialOnboarding(), state: active ? 'active' : 'done', step: scene.startsWith('build') ? 'build' : 'guide', guide: scene === 'intro' ? 'intro' : 'receipt',
  deviceId: targetId, workspaceId: 'companion', mainWindowId: scene === 'build-new' ? '' : 'main', model: { provider: 'claude', authType: 'oauth', claudeAccountId: '', metered: false }, sessionRefresh: scene.startsWith('build') && scene !== 'build-new' ? 'pending' : 'none' };
if (scene !== 'replay-none') localStorage.setItem(onboardingKey, JSON.stringify(record));
const bridge = { onOpenVoiceSettings: () => () => {}, hideBrowser: async () => {}, showBrowser: async () => {}, setBrowserBounds: async () => {}, onBrowserState: () => () => {}, getBrowserState: async () => ({ url: 'about:blank', title: '', canGoBack: false }), kimiCuStatus: async () => ({ installed: false }) };
export const deviceSource = { devices: () => devices, error: () => null, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }, localBridge: () => bridge };
const docs = { baseSource: 'app', mainAgentSource: 'app', mainAgentInclude: true, mainAgent: scene === 'build-new' ? null : { workspace: 'companion', name: 'Companion' }, docs: Object.fromEntries(['system', 'user', 'base', 'mainAgent', 'claude', 'agents'].map(key => [key, { key, state: 'missing', bytes: 0 }])) };
let posted = false, created = 'main';
export function createDeviceClient(_source, id) {
  const { value, agent } = data.get(id);
  return { deviceId: id, device: () => devices.find(item => item.id === id), revision: () => 1, key: (...parts) => [id, ...parts].join(':'), bridge, subscribe: deviceSource.subscribe, dispose() {},
    fileService: { async directory(location, path) { calls.push([id, 'directory', 'GET', { location, path }]); return { entries: ['notes.md', 'tasks.md'].map(name => ({ name, kind: 'file', size: 100 })), total: 2, returned: 2 }; }, async locations() { return { locations: [] }; } },
    projectService: { async list() { return []; } },
    health: async () => ({ now: new Date().toISOString(), startedAt: new Date().toISOString(), capabilities }),
    async api(route, options = {}) {
      calls.push([id, route, options.method || 'GET', options.body]);
      if (route === '/api/workspaces') return { workspaces: value.workspaces };
      if (route === '/api/agents/status') return value.agents;
      if (route === '/api/login/providers') return { pi: { available: true }, providers: [{ id: 'claude', name: 'Claude', installed: true, authTypes: ['oauth'], credential: 'claude', loggedIn: scene !== 'model-offline', accounts: [] }] };
      if (route === '/api/login' && options.method === 'POST') {
        posted = true; created = options.body.workspaceId === 'frontend' ? 'new-main' : 'main';
        files.set(id, options.body.wakeItems || []); value.agents[created] = { ...agent, id: created, workspace: options.body.workspaceId }; value.workspaces.find(item => item.id === options.body.workspaceId).windows = [created];
        return { loginId: 'file-login' };
      }
      if (route === '/api/login/state') return { active: null, last: posted ? { type: 'login_completed', loginId: 'file-login', windowId: created } : null };
      if (route.endsWith('/seat')) return { workspace: 'companion', runner: 'claude', modelProvider: 'claude', claudeHomeExplicit: false, wakeItems: files.get(id) };
      if (route.endsWith('/settings') && options.method === 'PATCH') { files.set(id, options.body.wakeItems); return { ok: true }; }
      if (route === '/api/side-windows') return { sides: value.sideWindows };
      if (route === '/api/window-open-options') return { workspaces: value.workspaces.map(row => ({ workspace: row.id, canOpen: { main: { ok: row.windows.length === 0 }, side: { ok: true } }, threads: [], sideWindows: [] })) };
      if (route === '/api/main-agent') return { workspace: 'companion', window: 'main', problem: null };
      if (route.endsWith('/sessions')) return { currentLocalSessionId: 'before', sessions: [] };
      if (route.endsWith('/session/new')) return { ok: true };
      if (route.endsWith('/docs')) return docs;
      if (route === '/api/projects' || route === '/api/projects?archived=all' || route === '/api/threads') return [];
      if (route === '/api/user-notifications') return { notifications: [] };
      if (route === '/api/meetings') return { meetings: [] };
      if (route === '/api/services') return { services: [] };
      throw Error('未配置的文件样张接口：' + route);
    },
  };
}
export const crew = client => data.get(client.deviceId).value;
window.onboardingSample = { calls, record: () => onboardingProgress.read(), stored: () => localStorage.getItem(onboardingKey), files: id => files.get(id), targetId };
