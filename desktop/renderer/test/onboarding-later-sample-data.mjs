import { controlSampleData } from './control-sample-data.mjs';
import { initialOnboarding, onboardingKey, onboardingProgress } from '../src/onboardingProgress.js';

const scene = new URLSearchParams(location.search).get('scene');
const remote = scene.startsWith('remote-'), targetId = remote ? 'remote' : 'local';
const capabilities = ['login', 'login-custom-providers', 'agent-status-detail'];
const devices = [{ id: 'local', kind: 'local', name: '这台电脑', state: 'ready', enabled: true, capabilities }, ...(remote ? [{ id: 'remote', kind: 'ssh', name: '远端服务器', state: 'ready', enabled: true, capabilities }] : [])];
const listeners = new Set(), calls = [], writes = [], docs = { system: '# 人格\n说清楚，做认真。', user: '', base: '', mainAgent: '', claude: '# 约定\n未经确认不发布。', agents: '# 工作手册\n先聊功能地图。' };
const appCopies = { base: '# 自带系统提示', mainAgent: '# 自带主 agent 提示词' };
let mainAgent = scene === 'build-other-main' ? { workspace: 'architect', problem: null, window: 'other-main' } : scene === 'docs-main' ? { workspace: 'companion', problem: null, window: 'sample-main' } : { workspace: null, problem: 'missing', window: null };
let failed = true, model = scene === 'build-mismatch' ? 'openai' : 'claude', session = 'session-before', posted = false;
const existing = !['build', 'build-gone', 'build-conflict'].includes(scene);
const data = new Map();
for (const device of devices) {
  const value = controlSampleData('tool-pending');
  const isTarget = device.id === targetId;
  const workspace = ['companion', 'architect', 'frontend', 'backend', 'auditor'].map(id => ({ id, displayName: id[0].toUpperCase() + id.slice(1), workDir: '/sample/' + id, windows: id === 'companion' && isTarget && existing ? ['sample-main'] : [] }));
  const agent = { ...value.agents.sample, id: 'sample-main', displayName: '主窗口', workspace: 'companion', transport: 'local', runner: 'claude', state: 'unspawned', launchReady: true };
  const room = { ...value.rooms.sample, messages: [], paging: scene === 'first-history' ? undefined : { older: null, reading: false, failed: false }, todo: [], approvals: {}, state: 'idle', activity: null, backgroundTasks: null };
  if ((scene.includes('receipt-history') && !scene.endsWith('-late')) || scene === 'build-history') room.messages = [{ id: 'old', role: 'user', date: '2026-11-11T00:00:00Z', text: '已经说过第一句话' }];
  Object.assign(value, { agents: isTarget && existing ? { 'sample-main': agent } : {}, workspaces: workspace, rooms: { 'sample-main': room }, sessions: {}, avatars: {}, profile: { name: '新用户' }, sidebarProfile: { name: '新用户' }, group: [], sideWindows: [], agentsReady: true, notice: '' });
  for (const name of ['saveProfileAvatar', 'saveProfileName', 'saveAvatar', 'saveName', 'refreshOrders', 'setNotice', 'abort', 'loadSessions', 'refreshCrew', 'answerApproval', 'answerMeeting']) value[name] = () => {};
  value.send = (...args) => { calls.push(['SEND', ...args]); }; value.listCommands = async () => [];
  data.set(device.id, { value, agent });
}
const baseRecord = { ...initialOnboarding(), step: scene.startsWith('docs') ? 'docs' : scene.startsWith('build') ? 'build' : 'guide', deviceId: targetId, workspaceId: 'companion',
  model: { provider: scene === 'docs-other' ? 'openai' : 'claude', authType: 'oauth', claudeAccountId: '', metered: false },
  mainWindowId: scene === 'build-recovered' ? '' : scene === 'build-gone' ? 'gone-window' : existing ? 'sample-main' : '',
  guide: scene === 'resume' ? 'tour' : ['intro', 'tour', 'tour-skip', 'tour-escape', 'remote-tour', 'missing-tour-target'].includes(scene) ? 'intro' : 'receipt', tourStep: scene === 'resume' ? 4 : 1,
  sessionRefresh: scene === 'build-existing' || scene.startsWith('build-session') ? 'pending' : 'none', state: scene.startsWith('first') ? 'done' : 'active' };
if (scene === 'build-ambiguous') { const { value, agent } = data.get(targetId); value.agents.second = { ...agent, id: 'second' }; value.workspaces[0].windows.push('second'); }
if (scene === 'first-other') { const { value, agent } = data.get(targetId); value.agents.second = { ...agent, id: 'second', displayName: '其他窗口' }; value.rooms.second = { ...value.rooms['sample-main'] }; value.workspaces[1].windows = ['second']; }
if (scene === 'guide-gone') { data.get(targetId).value.agents = {}; data.get(targetId).value.workspaces[0].windows = []; }
localStorage.setItem(onboardingKey, JSON.stringify(baseRecord));
const bridge = { onOpenVoiceSettings: () => () => {}, hideBrowser: async () => {}, showBrowser: async () => {}, setBrowserBounds: async () => {}, onBrowserState: () => () => {}, getBrowserState: async () => ({ url: 'about:blank', title: '', canGoBack: false }) };
export const deviceSource = { devices: () => devices, error: () => null, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }, localBridge: () => bridge };
const snapshot = () => ({ baseSource: docs.base ? 'workspace' : 'app', mainAgentSource: docs.mainAgent ? 'workspace' : 'app', mainAgentInclude: true, mainAgent: mainAgent.workspace ? { workspace: mainAgent.workspace, name: mainAgent.workspace[0].toUpperCase() + mainAgent.workspace.slice(1) } : null, docs: Object.fromEntries(Object.entries(docs).map(([key, content]) => [key, { key, file: { system: 'SYSTEM.md', user: 'USER.md', base: 'BASE-PROMPT.md', mainAgent: 'MAIN-AGENT.md', claude: 'CLAUDE.md', agents: 'AGENTS.md' }[key], state: content ? 'ready' : 'missing', bytes: new TextEncoder().encode(content).length }])) });
export function createDeviceClient(_source, id) {
  const { value, agent } = data.get(id);
  return { deviceId: id, device: () => devices.find(device => device.id === id), revision: () => 1, key: (...parts) => [id, ...parts].join(':'), bridge, subscribe: deviceSource.subscribe, dispose() {},
    fileService: { async file(location, file) { calls.push([id, 'file', location, file]); return { type: 'text', content: '# Global instructions' }; } },
    health: async () => ({ now: new Date().toISOString(), startedAt: new Date().toISOString(), capabilities }),
    async api(route, options = {}) {
      calls.push([id, route, options.method || 'GET', options.body]);
      if (route === '/api/workspaces') return { workspaces: value.workspaces };
      if (route === '/api/agents/status') return value.agents;
      if (route === '/api/login/providers') return { pi: { available: true }, providers: ['claude', 'openai'].map(id => ({ id, name: id === 'claude' ? 'Claude' : 'OpenAI', installed: true, authTypes: ['oauth'], credential: id === 'claude' ? 'claude' : 'oauth', loggedIn: true, accounts: [] })) };
      if (route === '/api/login' && options.method === 'POST') {
        posted = true; model = options.body.provider; value.agents['sample-main'] = { ...agent }; value.workspaces[0].windows = ['sample-main'];
        if (scene === 'build-conflict') throw Object.assign(Error('main window exists'), { status: 409, code: 'main_window_exists' });
        return { loginId: 'sample-login' };
      }
      if (route === '/api/login/state') return { active: null, last: posted ? { type: 'login_completed', loginId: 'sample-login', windowId: 'sample-main' } : null };
      if (route.endsWith('/seat')) return { workspace: 'companion', runner: model === 'claude' ? 'claude' : 'pi', modelProvider: model, claudeHome: '/sample/.claude', claudeHomeExplicit: false };
      if (route === '/api/side-windows') return { sides: [] };
      if (route === '/api/window-open-options') return { workspaces: value.workspaces.map(row => ({ workspace: row.id, canOpen: { main: { ok: row.windows.length === 0 }, side: { ok: true } }, threads: [], sideWindows: [] })) };
      if (route === '/api/main-agent') {
        if (options.method === 'PUT') { if (scene === 'build-put-failure' && failed) throw Object.assign(Error('样张后台：保存主 agent 失败'), { status: 500 }); mainAgent = { workspace: options.body.workspace, window: 'sample-main', problem: null }; }
        return mainAgent;
      }
      if (route.endsWith('/sessions')) return { currentLocalSessionId: session, sessions: [] };
      if (route.endsWith('/session/new')) {
        if (scene === 'build-session-busy' && failed) throw Object.assign(Error('agent is busy'), { code: 'agent_busy', status: 409 });
        if (scene !== 'build-session-unknown') session = 'session-after';
        if (scene.startsWith('build-session-') && failed) throw Error('连接中断：换会话结果未知');
        return { ok: true };
      }
      if (route.endsWith('/docs')) return snapshot();
      const match = route.match(/\/docs\/(\w+)/);
      if (match) {
        const key = match[1];
        if (options.method === 'PUT' || options.method === 'DELETE') { writes.push({ key, method: options.method, content: options.body?.content }); if (scene === 'docs-save-failure' && key === 'user' && failed) throw Object.assign(Error('样张后台：第二段写失败'), { status: 500 }); docs[key] = options.body?.content || ''; return { backedUp: true }; }
        return { ...snapshot().docs[key], content: docs[key] || appCopies[key] || '' };
      }
      if (route === '/api/projects' || route === '/api/threads') return [];
      if (route === '/api/user-notifications') return { notifications: [] };
      if (route === '/api/meetings') return { meetings: [] };
      if (route === '/api/services') return { services: [] };
      throw Error('未配置的后四步样张接口：' + route);
    },
  };
}
export const crew = client => data.get(client.deviceId).value;
window.onboardingSample = { calls, writes, record: () => onboardingProgress.read(), clearFailure: () => { failed = false; }, resolveSession: () => { session = 'session-after'; }, loadHistory: () => { const room = data.get(targetId).value.rooms['sample-main']; room.paging = { older: null, reading: false, failed: false }; room.messages = [{ id: 'old', role: 'user', date: '2026-11-11T00:00:00Z', text: '已经说过第一句话' }]; onboardingProgress.save({ ...onboardingProgress.read() }); }, docs: () => ({ ...docs }), save: onboardingProgress.save };
