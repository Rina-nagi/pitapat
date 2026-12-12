const scene = new URLSearchParams(location.search).get('scene') || '';
const part = scene.startsWith('mcp-') ? scene.slice(4) : '';
const copy = value => structuredClone(value);
const never = { state: 'never' }, connected = { state: 'connected' };
const item = (id, patch) => ({ id, name: id, enabled: true, args: [], env: [], headers: [], workspaceIds: [], status: connected, ...patch });

const eleven = item('elevenlabs', { type: 'url', url: 'https://api.elevenlabs.io/mcp', workspaceIds: ['desk', 'other'] });
const notion = item('notion', { type: 'command', command: 'npx', args: ['-y', '@notionhq/notion-mcp-server'], env: [{ name: 'NOTION_TOKEN', filled: true }], workspaceIds: ['desk'] });
const github = item('github', { type: 'command', command: 'docker', args: ['run', '-i', '--rm', 'ghcr.io/github/github-mcp-server'], env: [{ name: 'GITHUB_PERSONAL_ACCESS_TOKEN', filled: true }], workspaceIds: ['other', 'empty'], status: { state: 'failed', reason: '启动命令找不到：docker' } });
const figma = item('figma', { type: 'url', url: 'http://127.0.0.1:3845/mcp', status: never });
const sentry = item('sentry', { type: 'url', url: 'https://mcp.sentry.dev/mcp', headers: [{ name: 'Authorization', filled: true }], enabled: false, workspaceIds: ['empty'] });
const full = [eleven, notion, github, figma, sentry];
const authorizing = status => [{ ...eleven, status }, notion];
const imported = [notion, github, item('playwright', { type: 'command', command: 'npx', args: ['@playwright/mcp@latest'] })].map(entry => ({ ...entry, status: never, workspaceIds: ['desk', 'other', 'empty'] }));
const longEntry = item('acme-internal-knowledge-base-mcp', {
  type: 'url', url: 'https://mcp.example-company-with-a-very-long-domain-name.com/v1/organizations/home-and-the-mice/servers/knowledge-base/mcp?region=ap-northeast-1',
  headers: [{ name: 'X-Acme-Organization-Token', filled: true }, { name: 'X-Acme-Request-Signature', filled: true }],
  status: { state: 'failed', reason: '对方回 401：请求头 X-Acme-Organization-Token 可能填错了，或者已经过期。' },
  workspaceIds: ['一个名字特别特别长的工作区用来看看六十个字的时候设置页里会不会把开关挤出去或者撑破布局呢真的很长很长', 'desk'],
});

const STATES = {
  empty: [], 'ws-empty': [], upgrade: imported, long: [longEntry, notion],
  'auth-need': authorizing({ state: 'auth_required', reason: '要先在浏览器中授权。' }),
  'auth-wait': authorizing({ state: 'auth_required', reason: '要先在浏览器中授权。' }),
  'auth-ok': authorizing({ state: 'auth_pending' }),
  'auth-fail': authorizing({ state: 'auth_pending' }),
  'auth-expired': authorizing({ state: 'auth_invalid', reason: '对方撤销了授权。' }),
  'auth-server': authorizing({ state: 'auth_required', reason: '要先在浏览器中授权。' }),
};
const AFTER_PENDING = { 'auth-ok': connected, 'auth-fail': { state: 'auth_required', reason: '授权没有完成：你在浏览器中拒绝了。' } };

let entries = copy(STATES[part] ?? (part ? full : [])), reads = 0;
const reply = () => ({ entries: copy(entries) });
const find = id => entries.find(entry => entry.id === decodeURIComponent(id));
const pairs = values => Object.keys(values || {}).map(name => ({ name, filled: true }));

function readList() {
  reads += 1;
  if (part === 'unavailable') return Promise.reject(Error('synthetic offline'));
  if (part === 'loading') return new Promise(() => {});
  if (AFTER_PENDING[part] && reads > 1) entries[0].status = AFTER_PENDING[part];
  return Promise.resolve({ ...reply(), ...(part === 'upgrade' ? { imported: { count: 3 } } : {}) });
}

export function mcpApi(route, { method = 'GET', body } = {}) {
  if (route === '/api/mcp/external' && method === 'GET') return readList();
  if (route === '/api/mcp/external/import-notice/seen') return Promise.resolve({ ok: true });
  if (route === '/api/mcp/external' && method === 'POST') {
    const way = body.type === 'command' ? { command: body.command, args: body.args, env: pairs(body.env) } : { url: body.url, headers: pairs(body.headers) };
    entries.push(item(body.name, { type: body.type, ...way, workspaceIds: body.workspaceIds, status: never }));
    return Promise.resolve(reply());
  }
  const [, id, tail = ''] = route.match(/^\/api\/mcp\/external\/([^/]+)(\/.*)?$/) || [];
  const entry = id && find(id);
  if (!entry) return Promise.reject(Object.assign(Error('not found'), { status: 404 }));
  if (!tail && method === 'PATCH') { Object.assign(entry, { ...body, env: body.env ? pairs(body.env) : entry.env, headers: body.headers ? pairs(body.headers) : entry.headers }); return Promise.resolve(reply()); }
  if (!tail && method === 'DELETE') { entries = entries.filter(row => row !== entry); return Promise.resolve(reply()); }
  if (tail === '/enabled') return part === 'controls' ? new Promise(() => {}) : (entry.enabled = body.enabled, Promise.resolve(reply()));
  const workspace = tail.match(/^\/workspaces\/([^/]+)$/)?.[1];
  if (workspace) {
    const others = entry.workspaceIds.filter(other => other !== decodeURIComponent(workspace));
    entry.workspaceIds = body.enabled ? [...others, decodeURIComponent(workspace)] : others;
    return Promise.resolve(reply());
  }
  if (tail === '/authorization' && method === 'POST') { entry.status = { state: 'auth_pending' }; return Promise.resolve({ url: 'https://auth.example.test/authorize', expiresAt: '2026-12-10T12:00:00Z' }); }
  if (tail === '/authorization' && method === 'DELETE') { entry.status = { state: 'auth_required', reason: '要先在浏览器中授权。' }; return Promise.resolve({ ok: true }); }
  return Promise.reject(Error('样张没有配置 MCP 接口：' + method + ' ' + route));
}

export const mcpDeviceKind = part === 'auth-server' ? 'ssh' : 'local';
export const mcpBridge = part === 'window' ? { installKimiCu: async () => ({ opened: true }) } : {};
