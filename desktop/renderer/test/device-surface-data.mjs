import { sideIdentitySampleData, identityNames } from './side-identity-sample-data.mjs';

export const deviceNames = { full: identityNames.side, mouse: identityNames.longMouse, thread: identityNames.thread };
export const sampleTime = '2026-10-26T16:00:11Z';
export function deviceSurfaceData(kind) {
  const crew = sideIdentitySampleData(false);
  delete crew.agents.waiting; delete crew.rooms.waiting;
  for (const [id, agent] of Object.entries(crew.agents)) {
    Object.assign(agent, { state: 'idle', activity: null, turn: null, process: null, processAlive: true, transport: 'local', runner: 'pi', launchReady: true, provider: 'sample-provider', model: 'sample-model', effort: 'low' });
    crew.rooms[id] = { ...crew.rooms[id], approvals: {}, messages: [], wash: null, sessionPending: false };
  }
  Object.assign(crew.agents.sample, { state: 'busy', activity: { phase: 'thinking' }, turn: { startedAt: '2026-10-26T15:59:00Z', lastActivityAt: sampleTime } });
  Object.assign(crew.agents.sleep, { state: 'stopped', processAlive: false, process: { reason: 'stopped' } });
  crew.sideWindows = crew.sideWindows.filter(s => s.id !== 'waiting').map(s => ({ ...s, mouseName: deviceNames.mouse, side: { ...s.side, collected: false } }));
  crew.workspaces[0].displayName = '合成样张工位';
  if (kind === 'device-collected') crew.sideWindows.find(side => side.id === 'sleep').side.collected = true;
  if (kind === 'terminal') {
    crew.rooms.sample.state = 'busy';
    crew.rooms.sample.context = { tokens: 1200, window: 256000 };
    crew.rooms.sample.messages = [{ id: 'terminal-reply', role: 'assistant', text: '这是终端的合成回复，过程仍然可以阅读。', turn: { items: [{ id: 'terminal-tool', type: 'tool', tool: 'read', label: 'read example.md', input: {}, output: Array.from({ length: 12 }, (_, i) => '过程第' + (i + 1) + '行').join('\n'), status: 'done' }] } }];
  }
  if (kind === 'empty-agents') { crew.agents = {}; crew.rooms = {}; crew.workspaces[0].windows = []; crew.sideWindows = []; }
  for (const name of ['saveProfileAvatar','saveProfileName','saveAvatar','saveName','refreshOrders','setNotice','send','abort','loadSessions','refreshCrew','saveSettings','answerApproval','answerMeeting','resumeSideWindow']) crew[name] = async () => {};
  crew.listCommands = async () => [];
  crew.readTelegram = async () => kind === 'telegram-connected' ? { state: 'connected', username: 'synthetic_sample_bot', url: 'https://t.me/synthetic_sample_bot', bound: true } : { state: 'disconnected' };
  crew.connectTelegram = async () => ({ state: 'connected', username: 'synthetic_sample_bot', bound: false });
  crew.disconnectTelegram = async () => ({ state: 'disconnected' });
  return crew;
}
export function deviceSurfaceClient(kind, id, device, bridge) {
  const logs = ['info', 'warn', 'error'].map((level, index) => ({ seq: index + 1, ts: sampleTime, level, agent: index ? 'sample' : null, text: ['这是一行普通日志，没有进行真实操作。','这是一条用于检查换行和对比度的警告消息。','这是一条用于检查换行和对比度的报错消息。'][index] }));
  const providers = [1, 2, 3].map(n => ({ id: `sample-provider${n === 1 ? '' : '-' + n}`, name: `合成服务商 ${n}`, custom: true, loggedIn: true, credential: 'key', authTypes: ['api_key'], baseUrl: `https://provider-${n}.example.test/v1`, api: 'openai-completions' }));
  const services = [1, 2].map(n => ({ id: `sample-service-${n}`, name: `样张常驻服务 ${n}`, logs: 2, launchd: { state: 'running', pid: 100 + n, runs: 1 }, health: { state: 'ok', status: 200, ms: 2 } }));
  return { deviceId: id, device: () => device, revision: () => 1, key: (...parts) => [id, ...parts].join(':'), dispose() {}, subscribe: () => () => {}, bridge,
    health: async () => ({ now: sampleTime, startedAt: '2026-10-26T15:00:00Z', capabilities: ['agent-status-detail','agent-restart-wake','logs','usage','login-key-only','login-custom-providers','resident-services','device-resources'] }),
    api: async (route, options = {}) => {
      if (route === '/api/meetings') return { meetings: [] };
      if (route === '/api/device/resources') {
        if (kind === 'resources-unreadable') return { disk: null, memory: null };
        const low = kind === 'resources-low', GiB = 1024 ** 3;
        return { disk: { freeBytes: (low ? 9.5 : 86) * GiB, totalBytes: 926 * GiB, low }, memory: { availableBytes: (low ? 0.5 : 9.5) * GiB, totalBytes: 24 * GiB, low } };
      }
      if (route === '/api/services') {
        if (kind === 'services-error') throw Error('Synthetic service read failure');
        return { checkedAt: sampleTime, registry: kind === 'services-registry' ? { ok: false, error: '合成登记表格式错误' } : { ok: true }, services: kind === 'services-empty' ? [] : services };
      }
      if (/^\/api\/services\/[^/]+\/logs/.test(route)) return { files: ['stdout.log','stderr.log'].map(file => ({ path: '/synthetic/' + file, exists: true, lines: ['合成服务日志第一行', '第二行：没有实际访问本机服务'], truncated: false })) };
      if (/^\/api\/services\/[^/]+\/restart/.test(route)) return { confirmed: false };
      if (route === '/api/login/providers') { if (kind === 'keys-error') throw Error('Synthetic key read failure'); return { pi: { available: true }, providers }; }
      if (route.startsWith('/api/login/models')) return { models: [{ id: 'sample-model', name: '合成模型' }] };
      if (route.startsWith('/api/logs')) return { entries: kind === 'logs-empty' ? [] : logs, oldest: 1, newest: 3 };
      if (route.startsWith('/api/usage/rows')) return { rows: [], nextCursor: null };
      if (route.startsWith('/api/usage')) return { groups: route.includes('billing=unknown') ? [] : [{ key: 'primary', providers: ['sample-provider'], calls: 5, input: 200, output: 100, cacheRead: 50, cacheWrite: 0, listPriceUsd: .02, withoutListPrice: 0 }] };
      if (route === '/api/phone/phones') return { phones: kind === 'phone-paired' ? [1, 2].map(n => ({ id: `synthetic-phone-${n}`, name: `样张手机 ${n}`, createdAt: sampleTime, connected: n === 1, pushEnabled: n === 1 })) : [] };
      if (route === '/api/phone/codes' && options.method === 'POST') return { code: 'synthetic-not-a-real-code', expiresAt: '2026-10-26T16:10:11Z' };
      if (route === '/api/phone/codes/current') return { state: 'live', expiresAt: '2026-10-26T16:10:11Z' };
      if (route === '/api/threads') return [];
      if (route === '/api/orders/meta/states') return { states: ['assigned', 'in_progress'] };
      if (route.startsWith('/api/orders?')) return { orders: [{ id: 'SAMPLE-001', title: '合成工单', status: 'in_progress', assignee: 'primary' }], nextCursor: null };
      if (route.startsWith('/api/orders/')) return { id: 'SAMPLE-001', title: '合成工单', status: 'in_progress', assignee: 'primary', description: '不是真实项目数据', logs: [], logs_count: 0, logs_cursor: null, timeline: [], timeline_count: 0, timeline_cursor: null };
      throw Error('Unexpected device surface fixture API: ' + route);
    },
  };
}
