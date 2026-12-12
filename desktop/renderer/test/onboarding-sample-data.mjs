import { controlSampleData } from './control-sample-data.mjs';
import { initialOnboarding, onboardingKey } from '../src/onboardingProgress.js';

export const scene = new URLSearchParams(location.search).get('scene') || 'device';
const retryScene = scene.startsWith('retry-'), savedApi = scene.startsWith('login-saved-');
const remoteScene = scene === 'remote-model' || scene === 'api-settings' || retryScene;
const listeners = new Set();
export const calls = [];
const capabilities = ['login', 'login-key-only', 'agent-status-detail'];
let devices = [{ id: 'local', kind: 'local', name: '这台电脑', state: 'ready', enabled: true, capabilities }, ...(remoteScene ? [{ id: 'remote', kind: 'ssh', name: '远端服务器', state: retryScene ? 'offline' : 'ready', reason: retryScene ? scene.split('-').at(-1) : '', enabled: true, capabilities }] : [])];
const workspaces = (scene === 'workspace' ? ['companion'] : ['companion', 'architect', 'frontend', 'backend', 'auditor']).map(id => ({ id, displayName: id[0].toUpperCase() + id.slice(1), companion: id === 'companion', windows: [], lockedMouse: savedApi ? 'Saved' : '', workDir: '/sample/' + id }));
let modelReads = 0, loginCompleted = false, credentialsReady = false;
const loggedOut = scene === 'login' || scene.startsWith('login-');
const providers = () => savedApi
  ? [{ id: 'claude', name: 'Claude', authTypes: ['oauth'], credential: 'claude', loggedIn: false }, { id: 'openai', name: 'OpenAI', authTypes: ['api_key'], credential: 'key', loggedIn: credentialsReady }]
  : scene === 'api' || (scene === 'api-settings' && modelReads < 3)
    ? [{ id: 'openai', name: 'OpenAI', authTypes: ['oauth', 'api_key'], credential: 'key', loggedIn: true }]
    : [{ id: 'claude', name: 'Claude', authTypes: ['oauth'], credential: 'claude', loggedIn: !loggedOut || loginCompleted, accounts: loginCompleted && scene !== 'login-default' ? [{ id: 'account-sample', name: 'Sample', loggedIn: true }] : [] }, { id: 'openai', name: 'OpenAI', authTypes: ['oauth', 'api_key'], credential: 'oauth', loggedIn: !loggedOut }];
if (retryScene || scene.startsWith('login-') || ['workspace', 'model', 'remote-model', 'login', 'api', 'api-settings', 'docs'].includes(scene)) {
  localStorage.setItem(onboardingKey, JSON.stringify({ ...initialOnboarding(), step: scene === 'workspace' || scene.startsWith('retry-workspace-') ? 'workspace' : scene === 'docs' ? 'docs' : 'model', deviceId: remoteScene ? 'remote' : 'local', workspaceId: 'companion', model: scene === 'docs' ? { provider: 'claude', authType: 'oauth', claudeAccountId: '', metered: false } : null }));
}
const notify = () => listeners.forEach(listener => listener());
export const bridge = { onOpenVoiceSettings: () => () => {}, hideBrowser: async () => {}, showBrowser: async () => {}, setBrowserBounds: async () => {}, onBrowserState: () => () => {}, getBrowserState: async () => ({ url: 'about:blank', title: '', canGoBack: false }) };
export const deviceSource = {
  devices: () => devices, error: () => null, subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); }, localBridge: () => bridge,
  async listTailscalePeers() { calls.push(['tailscale']); return { state: 'ok', peers: [{ name: '远端服务器', os: 'linux', online: true, address: 'server.example' }, { name: '备用电脑', os: 'macOS', online: false, address: 'laptop.example' }] }; },
  async add({ sshTarget, name }) { const reason = scene.startsWith('failure-') ? scene.slice(8) : ''; const device = { id: 'remote', kind: 'ssh', name: name || '远端服务器', sshTarget, enabled: true, state: reason ? 'offline' : 'ready', reason, capabilities }; devices = [...devices, device]; notify(); return device; },
  async remove(id) { devices = devices.filter(device => device.id !== id); notify(); },
  async retry(id) { calls.push(['retry', id]); devices = devices.map(device => device.id === id ? { ...device, state: 'ready', reason: '' } : device); notify(); },
};
export function createDeviceClient(_source, id) {
  return { deviceId: id, device: () => devices.find(device => device.id === id), revision: () => 1, key: (...args) => [id, ...args].join(':'), bridge, subscribe: deviceSource.subscribe, dispose() {},
    fileService: { file: async () => ({ type: 'text', content: '# Sample global instructions' }) },
    health: async () => ({ now: new Date().toISOString(), startedAt: new Date().toISOString(), capabilities }),
    async api(route, options) {
      calls.push([id, route, options?.method || 'GET']);
      if (route === '/api/workspaces') return { workspaces };
      if (route.endsWith('/docs')) return { baseSource: 'app', docs: Object.fromEntries(['system', 'user', 'base', 'claude', 'agents'].map(key => [key, { key, state: 'missing', bytes: 0 }])) };
      if (route === '/api/login/providers') { modelReads++; return { providers: providers(), pi: { available: true } }; }
      if (route === '/api/agents/status') return {};
      if (route === '/api/login' && options?.method === 'POST') { loginCompleted = true; credentialsReady = scene === 'login-saved-api'; calls.push(['login-body', options.body]); return { loginId: 'sample-login' }; }
      if (route === '/api/login/state') return { active: null, last: { type: 'login_completed', loginId: 'sample-login', windowId: 'sample-main' } };
      if (route === '/api/agents/sample-main/seat') return savedApi ? { workspace: 'companion', runner: 'pi', modelProvider: 'openai' } : { workspace: 'companion', runner: 'claude', modelProvider: 'claude', claudeHome: scene === 'login-default' ? '/fixture/home/.claude' : '/sample/accounts/account-sample', claudeHomeExplicit: scene !== 'login-default' };
      if (route === '/api/side-windows') return { sides: [] };
      if (route === '/api/window-open-options') return { workspaces: workspaces.map(item => ({ workspace: item.id, canOpen: { main: { ok: true }, side: { ok: true } }, threads: [], sideWindows: [] })) };
      if (route === '/api/projects' || route === '/api/projects?archived=all' || route === '/api/threads') return [];
      if (route === '/api/user-notifications') return { notifications: [] };
      if (route === '/api/meetings') return { meetings: [] };
      if (route === '/api/usage') return { agents: {}, totals: {} };
      if (route === '/api/services') return { services: [] };
      throw Error('未配置的样张接口：' + route);
    },
  };
}
const data = controlSampleData('tool-pending');
Object.assign(data, { agents: {}, workspaces, rooms: {}, sessions: {}, avatars: {}, profile: { name: '新用户', avatar: '' }, group: [], sideWindows: [], agentsReady: true });
for (const name of ['saveProfileAvatar', 'saveProfileName', 'saveAvatar', 'saveName', 'refreshOrders', 'setNotice', 'send', 'abort', 'loadSessions', 'refreshCrew', 'answerApproval', 'answerMeeting']) data[name] = () => {};
data.listCommands = async () => [];
export const crew = () => data;
window.onboardingSample = { calls, record: () => JSON.parse(localStorage.getItem(onboardingKey)), modelReads: () => modelReads, confirmCredentials: () => { credentialsReady = true; } };
