import { mcpApi, mcpBridge, mcpDeviceKind } from './settings-sample-mcp-data.mjs';
import { voiceApi } from './settings-sample-voice-data.mjs';
const workspace = { id: 'desk', displayName: '杏色小桌子', mouseName: '主鼠', workDir: '/sample/desk', windows: ['codex', 'side'] };
const other = { id: 'other', displayName: '架构小桌子', mouseName: '架构鼠', workDir: '/sample/other', windows: ['architect'] };
let workspaces = [workspace, other, { id: 'empty', displayName: '空工作区', mouseName: '新鼠', workDir: '/sample/empty', windows: [] }];
let agents = Object.fromEntries([['codex', '主鼠', 'desk'], ['side', '主鼠 · 设置入口', 'desk'], ['architect', '架构鼠', 'other']].map(([id, displayName, workspace]) => [id, { id, displayName, workspace, runner: 'pi', modelProvider: 'openai', capabilities: { modelSelection: true, modelRequired: true, idleShutdown: true, slashCommands: true, liveCommandList: true }, transport: 'local', state: 'idle', model: null, launchReady: true, permissions: 'ask', kimiCu: true, idleShutdown: true, avatarRevision: null, workDir: '/sample/' + workspace }]));
const side = { id: 'side', displayName: '主鼠 · 设置入口', workspace: 'desk', mouseName: '主鼠', side: { parentThread: '设置入口', collected: false } };
let archived = [{ id: 'old', workspaceId: 'old-desk', workspaceName: '以前的小桌子', mouseName: '旧鼠', workDir: '/sample/old', windowCount: 1, archivedAt: '2026-11-04T12:00:00Z', restoredAt: null, workDirExists: true, active: false, avatarSkipped: true }];
if (new URLSearchParams(location.search).get('scene')?.startsWith('mobile-settings-')) archived.push({ ...archived[0], id: 'older', workspaceId: 'older-desk', workspaceName: '更早的小桌子', mouseName: '更早的鼠', workDir: '/sample/older', archivedAt: '2026-10-20T08:00:00Z', avatarSkipped: false });
const pagedArchives = Array.from({ length: 60 }, (_, i) => ({ ...archived[0], id: `archive-${i + 1}`, workspaceId: `old-desk-${i + 1}`, workspaceName: `以前的第 ${i + 1} 个小桌子`, workDir: `/sample/old-${i + 1}` }));
let profile = { name: '示例用户', avatar: null }, main = { workspace: 'other', window: 'architect', problem: null };
const images = new Map(), calls = [], avatarReads = [], envReads = [];
let env = { EXAMPLE_ALPHA: 'sample-hidden-alpha', EXAMPLE_BETA: 'sample-hidden-beta' };
const envRules = { namePattern: '^[A-Z_][A-Z0-9_]*$', nameMaxLength: 64, valueMaxLength: 4096, maxEntries: 50, reservedPrefixes: ['MOUSECREW_'], reservedNames: ['HOME'] };
const sideLimits = [{ workspace: 'desk', awake: 1, limit: 3 }, { workspace: 'other', awake: 0, limit: 2 }, { workspace: 'empty', awake: 0, limit: 1 }];
const scene = new URLSearchParams(location.search).get('scene');
if (scene === 'mixed' || scene === 'nonlocal') {
  for (const transport of ['remote', 'terminal']) agents[transport] = { id: transport, transport, workspace: 'desk', displayName: transport, state: 'idle', avatarRevision: null };
  if (scene === 'nonlocal') { delete agents.codex; delete agents.side; }
  workspace.windows = ['remote', 'terminal', ...(scene === 'mixed' ? ['codex', 'side'] : [])];
}
const appUpdate = {
  'update-source': { supported: false, state: 'idle', version: null, error: null },
  'update-latest': { supported: true, state: 'latest', version: null, error: null },
  'update-ready': { supported: true, state: 'ready', version: '9.0.2', error: null },
}[scene] ?? { supported: true, state: 'idle', version: null, error: null };
window.settingsFixture = { calls, avatarReads, envReads, archiveError: null, hub: true };
const copy = value => structuredClone(value);
export const bridge = { onOpenVoiceSettings: listener => { window.settingsFixture.openVoice = listener; return () => {}; }, ...mcpBridge, startLogin() {}, openMcpAuthorization: async () => ({ ok: true }), getAppUpdate: async () => copy(appUpdate), checkAppUpdate: async () => copy(appUpdate), onAppUpdate: () => () => {}, getProfile: async () => copy(profile), setProfileName: async name => { calls.push({ profileName: name }); profile = { ...profile, name }; return copy(profile); }, setProfileAvatar: async bytes => { calls.push({ profileAvatarBytes: bytes.length }); profile = { ...profile, avatar: './assets/terminal-mouse.png' }; return copy(profile); } };
const device = { id: 'local', kind: mcpDeviceKind, name: '这台电脑', state: 'ready', enabled: true, capabilities: ['login'], version: scene?.startsWith('update-') ? '9.0.1' : undefined };
export const deviceSource = { devices: () => [device], subscribe: () => () => {}, localBridge: () => bridge };
export function createDeviceClient(source, id = 'local') {
  return { deviceId: id, device: () => source.devices().find(row => row.id === id) || { ...device, id }, revision: () => 1, key: (...parts) => [id, ...parts].join(':'), dispose() {}, subscribe: () => () => {}, bridge,
    readProfile: async () => ({ name: profile.name, version: '1', avatarRevision: null }), readProfileAvatar: async () => null,
    readWindowAvatar: async windowId => { avatarReads.push(windowId); if (agents[windowId]?.transport !== 'local') throw Object.assign(Error('window_not_local'), { status: 409 }); return images.get(agents[windowId]?.workspace) || null; },
    api: async (route, options = {}) => {
      if (options.method) calls.push({ route, method: options.method, body: options.body, png: !!options.png });
      if (route.startsWith('/api/agents/status')) return copy(agents);
      if (route === '/api/workspaces') return { workspaces: copy(workspaces) };
      if (route === '/api/side-windows') return { sides: agents.side ? [copy(side)] : [], queued: [], workspaces: copy(sideLimits) };
      if (route === '/api/workspace-archives' || route.startsWith('/api/workspace-archives?')) {
        if (scene !== 'global-archives-pages') return { archives: copy(archived) };
        if (window.settingsFixture?.archivesAll) return { archives: copy(pagedArchives), nextCursor: null };
        const cursor = new URLSearchParams(route.split('?')[1] || '').get('cursor');
        return cursor === 'archives-2' ? { archives: copy(pagedArchives.slice(50)), nextCursor: null } : { archives: copy(pagedArchives.slice(0, 50)), nextCursor: 'archives-2' };
      }
      if (route === '/api/main-agent') { if (options.method === 'PUT') main = { workspace: options.body.workspace, window: 'codex', problem: null }; return copy(main); }
      if (route === '/api/projects/candidates') return { consent: 'no', candidates: [], skipped: [] };
      if (route === '/api/projects' || route === '/api/projects?archived=all' || route === '/api/threads') return [];
      if (route === '/api/asks') return { asks: [] };
      let match;
      if ((match = route.match(/^\/api\/agents\/([^/]+)\/env$/))) {
        if (options.method === 'PUT') { env = copy(options.body.env); return { env: copy(env), restart: [] }; }
        envReads.push(decodeURIComponent(match[1])); return { env: copy(env), rules: envRules };
      }
      if ((match = route.match(/^\/api\/workspaces\/([^/]+)\/side-limit$/)) && options.method === 'PUT') {
        const row = sideLimits.find(row => row.workspace === decodeURIComponent(match[1])); row.limit = options.body.limit; return copy(row);
      }
      if (route === '/api/agents/seats') return copy(agents);
      if ((match = route.match(/^\/api\/agents\/([^/]+)\/seat$/))) return copy(agents[decodeURIComponent(match[1])]);
      if ((match = route.match(/^\/api\/agents\/([^/]+)\/avatar$/)) && options.method === 'PUT') {
        const target = agents[decodeURIComponent(match[1])];
        if (target.transport !== 'local') throw Object.assign(Error('window_not_local'), { status: 409 });
        const workspaceId = target.workspace; images.set(workspaceId, options.png);
        for (const agent of Object.values(agents)) if (agent.workspace === workspaceId && agent.transport === 'local') agent.avatarRevision = String(Date.now());
        return { ok: true };
      }
      if ((match = route.match(/^\/api\/workspaces\/([^/]+)$/)) && options.method === 'PATCH') {
        const workspace = workspaces.find(row => row.id === decodeURIComponent(match[1])); Object.assign(workspace, options.body);
        if (workspace.id === 'desk' && Object.hasOwn(options.body, 'mouseName')) agents.codex.displayName = options.body.mouseName;
        return { workspace: copy(workspace) };
      }
      if ((match = route.match(/^\/api\/workspaces\/([^/]+)\/archive$/))) {
        if (window.settingsFixture.archiveError) throw Object.assign(Error('synthetic rejection'), { code: window.settingsFixture.archiveError, status: window.settingsFixture.archiveError === 'archive_write_failed' ? 500 : 409 });
        const workspace = workspaces.find(row => row.id === decodeURIComponent(match[1]));
        const record = { id: 'saved', workspaceId: workspace.id, workspaceName: workspace.displayName, mouseName: workspace.mouseName, workDir: workspace.workDir, windowCount: workspace.windows.length, archivedAt: '2026-11-05T00:00:00Z', workDirExists: true, active: false };
        archived.push(record); workspaces = workspaces.filter(row => row.id !== workspace.id);
        agents = Object.fromEntries(Object.entries(agents).filter(([, agent]) => agent.workspace !== workspace.id)); return { archive: copy(record) };
      }
      if (scene === 'mobile-settings-restoring' && /^\/api\/workspace-archives\/[^/]+\/restore$/.test(route)) return new Promise(() => {});
      if (route === '/api/workspace-archives/saved/restore') {
        const archive = archived.find(row => row.id === 'saved'); archive.restoredAt = '2026-11-05T00:01:00Z'; archive.active = true;
        workspaces.push(workspace); for (const id of workspace.windows) agents[id] = { id, displayName: id === 'codex' ? workspace.mouseName : '主鼠 · 设置入口', workspace: 'desk', transport: 'local', state: 'stopped', runner: 'pi', avatarRevision: null };
        return { archive: copy(archive), workspace: copy(workspace) };
      }
      if (route === '/api/main-agent/brains') return { providers: [{ id: 'openai-codex', name: 'Codex', loggedIn: true, billing: 'subscription', models: [{ id: 'gpt-5' }] }] };
      if (route.match(/^\/api\/main-agent\/workspaces\/[^/]+\/fallback$/)) return { fallback: null, swaps: [] };
      if (route.match(/^\/api\/workspaces\/[^/]+\/docs-sync$/)) return { enabled: true, connected: true, conflicts: [] };
      if (route.match(/^\/api\/workspaces\/[^/]+\/docs$/)) return { docs: Object.fromEntries(['system', 'user', 'base', 'claude', 'agents'].map(key => [key, { key, state: 'missing', bytes: 0, symlink: false }])), baseSource: 'app' };
      if (route === '/api/user-notifications') return { notifications: [] };
      if (route === '/api/attachments/limits') return { count: 5 };
      if (route === '/api/browser/owner') return { available: false };
      if (route === '/api/orders/meta/states') return { states: [] };
      if (route.startsWith('/api/orders?')) return { orders: [], nextCursor: null };
      if (route === '/api/meetings') return { meetings: [] };
      if (route.startsWith('/api/meeting-requests')) return { requests: [] };
      if (route.startsWith('/api/agent/') && route.includes('/history?')) return { messages: [{ id: 1, ts: '2026-11-05T03:00:00Z', role: 'assistant', content: route.includes('/side/') ? '这是设置入口副窗，头像跟着工作区走。' : '这是主窗，和设置入口副窗使用同一张头像。', metadata: {} }], older: null };
      if (route.includes('/history?')) return { messages: [], older: null };
      if (/^\/api\/agents\/[^/]+\/sessions$/.test(route)) return { sessions: [], currentLocalSessionId: null };
      if (route.endsWith('/turn')) return { server: 'settings-sample', seq: 0, turn: null };
      if (route.endsWith('/todo')) return { items: [] };
      if (route.endsWith('/background-tasks')) return { sessionId: null, updatedAt: null, tasks: [] };
      if (route === '/api/integrations/kimi-cu') return { installed: true };
      if (route.startsWith('/api/mcp/external')) return mcpApi(route, options);
      if (route.startsWith('/api/voice/')) return voiceApi(route, options);
      throw Error('样张没有配置接口：' + route);
    },
  };
}
export function subscribeSSE(options) { let closed = false; queueMicrotask(() => { if (!closed) { options.onState('connected'); options.onEvent({ type: 'connected', server: 'settings-sample', seq: 0 }, '0'); } }); return { close() { closed = true; }, reconnect() {} }; }
export function useHomeGroup() { return { enabled: window.settingsFixture.hub, connected: true, name: '家里的群', unread: 0 }; }
const session = { phase: 'connected', revision: 1 };
export const createWebDeviceSource = () => ({ devices: () => [{ id: 'home', name: '家这台', kind: 'web', state: 'ready', capabilities: [] }], offers: () => [], session: () => session, subscribe: () => () => {}, start() {} });
