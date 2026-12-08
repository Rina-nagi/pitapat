// Self-use regression: real pi + fake completions upstream + fake home server.
// A group message carrying an orderRef arrives over the home SSE stream and
// must be routed into a per-mouse side window (open + deliver; second message
// to the same awake side), while a plain @ mention still lands in the front.
async function main() {
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = process.env.HOME_SIDE_ROOT;
const TREE = process.env.HOME_SIDE_TREE;
const { build } = require(path.join(TREE, 'src/server'));

const LOCAL_TOKEN = 'app-live-local';
const HOME_TOKEN = 'app-live-home';
const log = (...a) => console.log(...a);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function listen(server, port = 0) {
  await new Promise(r => server.listen(port, '127.0.0.1', r));
  return `http://127.0.0.1:${server.address().port}`;
}
const readBody = (req) => new Promise(r => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => r(Buffer.concat(chunks).toString()));
});

// ---------- fake upstream ----------
const upstreamCalls = [];
const upstream = http.createServer(async (req, res) => {
  const body = await readBody(req);
  let parsed = null; try { parsed = JSON.parse(body); } catch {}
  upstreamCalls.push({ url: req.url, body: body.slice(0, 200_000) });
  if (!req.url.includes('/chat/completions')) { res.writeHead(404).end(); return; }
  const chunk = (delta, finish) => `data: ${JSON.stringify({
    id: 'chatcmpl-live', object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason: finish || null }],
  })}\n\n`;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  res.write(chunk({ role: 'assistant' }));
  res.write(chunk({ content: 'live-ok' }));
  res.write(chunk({}, 'stop'));
  res.write(`data: ${JSON.stringify({ id: 'chatcmpl-live', object: 'chat.completion.chunk',
    choices: [{ index: 0, delta: {}, finish_reason: null }],
    usage: { prompt_tokens: 1200, completion_tokens: 10, total_tokens: 1210 } })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
});
const upstreamUrl = await listen(upstream);

// ---------- fake home: SSE streams + orders + threads ----------
const homeCalls = [];
const streams = new Map();
const threads = new Map();
threads.set('主线甲', { thread: '主线甲', owner: 'mouse-a', status: '进行中',
  kind: '主线', project: 'mousecrew', goal: '把换窗做好', next: '', plan_items: [], log: [] });
threads.set('主线乙', { thread: '主线乙', owner: 'mouse-a', status: '进行中',
  kind: '主线', project: 'mousecrew', goal: '审好', next: '', plan_items: [], log: [] });
const send = (channel, event) => {
  for (const res of streams.get(channel) || []) res.write(`data: ${JSON.stringify(event)}\n\n`);
};
const home = http.createServer(async (req, res) => {
  const body = await readBody(req);
  homeCalls.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
  const url = new URL(req.url, 'http://h');
  const authed = req.headers.authorization === `Bearer ${HOME_TOKEN}`;
  if (!authed) { res.writeHead(401).end(); return; }
  if (url.pathname === '/api/group/events' || url.pathname === '/api/dm/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(': connected\n\n');
    const clients = streams.get(url.pathname) || new Set(); clients.add(res);
    streams.set(url.pathname, clients);
    res.on('close', () => clients.delete(res));
    return;
  }
  res.setHeader('Content-Type', 'application/json');
  const name = decodeURIComponent(url.pathname.replace('/api/threads/', ''));
  if (req.method === 'GET' && url.pathname === '/api/group/history') res.end('{"messages":[]}');
  else if (req.method === 'GET' && url.pathname === '/api/dm/pending') res.end('{"pending":[]}');
  else if (req.method === 'GET' && url.pathname === '/api/threads') {
    let rows = [...threads.values()];
    if (url.searchParams.get('parent')) rows = rows.filter(r => r.parent === url.searchParams.get('parent'));
    if (url.searchParams.get('kind')) rows = rows.filter(r => r.kind === url.searchParams.get('kind'));
    res.end(JSON.stringify({ threads: rows }));
  }
  else if (req.method === 'GET' && url.pathname.startsWith('/api/threads/')) res.end(JSON.stringify(threads.get(name) || { error: 'no' }));
  else if (req.method === 'POST' && url.pathname === '/api/threads') {
    const t = JSON.parse(body);
    const row = { ...t, name: t.thread };
    threads.set(row.thread, row);
    res.end(JSON.stringify({ ok: true, data: row }));
  }
  else if (req.method === 'PATCH' && url.pathname.startsWith('/api/threads/')) {
    Object.assign(threads.get(name) || {}, JSON.parse(body));
    res.end(JSON.stringify({ ok: true, data: threads.get(name) }));
  }
  else if (req.method === 'GET' && url.pathname.startsWith('/api/orders/')) {
    const id = decodeURIComponent(url.pathname.slice('/api/orders/'.length));
    if (id === 'APP-1') res.end(JSON.stringify({ id, status: 'assigned', thread: '主线甲', title: '副窗' }));
    else if (id === 'APP-2') res.end(JSON.stringify({ id, status: 'assigned', thread: '主线乙', title: '审' }));
    else if (id === 'APP-404') res.end(JSON.stringify({ id, status: 'assigned', title: '没挂线' }));   // thread missing on purpose
    else res.end(JSON.stringify({ error: 'no' }));
  }
  else if (req.method === 'POST' && url.pathname === '/api/agents/presence') res.end('{"ok":true}');
  else { res.writeHead(404); res.end('{}'); }
});
const homeUrl = await listen(home);

// ---------- fake pi ----------
const piDir = path.join(ROOT, 'pi-agent');
fs.mkdirSync(piDir, { recursive: true });
fs.writeFileSync(path.join(piDir, 'auth.json'), '{}');
fs.writeFileSync(path.join(piDir, 'settings.json'), JSON.stringify({ defaultProvider: 'livefake', defaultModel: 'live-model' }));
const ext = path.join(ROOT, 'provider.ts');
fs.writeFileSync(ext, `
export default function (pi) {
  pi.registerProvider("livefake", {
    name: "Live Fake",
    baseUrl: ${JSON.stringify(upstreamUrl)},
    api: "openai-completions",
    apiKey: "sk-live-fake",
    models: [{ id: "live-model", name: "Live Model", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 2_000_000, maxTokens: 64000 }],
  });
}
`);

// ---------- backend ----------
const dataDir = path.join(ROOT, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const tokenFile = path.join(dataDir, 'auth.json');
const homeTokenFile = path.join(dataDir, 'home-token.json');
fs.writeFileSync(tokenFile, JSON.stringify({ token: LOCAL_TOKEN }), { mode: 0o600 });
fs.writeFileSync(homeTokenFile, JSON.stringify({ token: HOME_TOKEN }), { mode: 0o600 });
fs.writeFileSync(path.join(dataDir, 'home-bridge.json'), JSON.stringify({
  privateUrl: homeUrl, publicUrl: homeUrl, tokenFile: './home-token.json',
  orderPrefixes: ['APP'],
}));
const workspaceDir = path.join(ROOT, 'ws');
const sessionDir = path.join(workspaceDir, '.mousecrew/sessions/main');
fs.mkdirSync(sessionDir, { recursive: true });

const roster = [{
  id: 'main', displayName: 'Agent', workspace: 'ws', transport: 'local', runner: 'pi',
  permissions: 'never', workDir: workspaceDir,
  pi: {
    provider: 'livefake', model: 'live-model',
    command: [process.env.HOME_SIDE_PI_CMD || 'pi'],
    env: { PI_CODING_AGENT_DIR: piDir, ELECTRON_RUN_AS_NODE: '1' },
    sessionDir, extensions: [ext], args: [],
  },
  homeIdentity: { id: 'mouse-a', aliases: ['Agent'] },
}];

const workspaces = [{ id: 'ws', displayName: 'W', workDir: workspaceDir, sideIdleMs: 60000 }];
const agentsFile = path.join(ROOT, 'agents.json');
fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: roster }, null, 2));

const freePort = await new Promise((resolve) => {
  const probe = http.createServer();
  probe.listen(0, '127.0.0.1', () => {
    const p = probe.address().port;
    probe.close(() => resolve(p));
  });
});
const config = {
  host: '127.0.0.1', port: freePort, dbPath: path.join(dataDir, 'live.db'),
  archivePath: path.join(dataDir, 'archive.jsonl'),
  projectsDir: path.join(ROOT, 'projects'),
  projectDiscoveryFile: path.join(dataDir, 'project-discovery.json'),
  tokenFile,
  projects: [{ id: 'mousecrew', name: 'Mousecrew', prefix: 'APP' }],
  nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
  notify: { type: 'none' }, remoteBridge: { enabled: false },
  workspaces,
  claudeAccountsDir: path.join(dataDir, 'accounts'),
  homeBridge: { privateUrl: homeUrl, publicUrl: homeUrl, tokenFile: homeTokenFile,
    orderPrefixes: ['APP'], humanField: 'pending_owner' },
  crewMcp: { url: `http://127.0.0.1:${freePort}/mcp/crew`, tokenFile },
};
const { normalizeAgent } = require(path.join(TREE, 'src/config'));
const agents = roster.map(a => normalizeAgent(a, workspaces));
const ctx = build({ config, agents, roster, agentsFile });
ctx.homeBridge?.start();
const backend = http.createServer(ctx.app);
const base = await listen(backend, freePort);
log('BACKEND', base);
log('HOME', homeUrl);

// wait for the home bridge to connect (both SSE streams open)
for (let i = 0; i < 60 && !(streams.get('/api/group/events')?.size && streams.get('/api/dm/events')?.size); i++) await sleep(500);
log('SSE_OPEN', streams.get('/api/group/events')?.size, streams.get('/api/dm/events')?.size);

// 1) a group message carrying orderRef APP-1 — should open a side and land there
send('/api/group/events', { type: 'message', sender: 'home-test', room: 'test-room',
  content: '@Agent APP-1 派给你了：把分窗做上', order_id: 'APP-1', id: 'm-1',
  ts: new Date().toISOString() });

// wait for a branch row named Agent · 主线甲 on the fake home
for (let i = 0; i < 80 && !threads.has('Agent · 主线甲'); i++) await sleep(500);
log('BRANCH_CREATED', threads.has('Agent · 主线甲'));

// wait for the side window to appear on the local roster
let sideId = null;
for (let i = 0; i < 80; i++) {
  const rows = JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents;
  const side = rows.find(a => a.side && a.side.parent === 'main');
  if (side) { sideId = side.id; break; }
  await sleep(500);
}
log('SIDE_OPENED', sideId);
if (sideId) {
  const row = JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents.find(a => a.id === sideId);
  log('SIDE_NAME', row.displayName, 'BRANCH', row.side.branch, 'PARENT_THREAD', row.side.parentThread);
}

// the order message text must reach the side's turn on the fake upstream
for (let i = 0; i < 80 && !upstreamCalls.some(c => c.body.includes('APP-1 派给你了')); i++) await sleep(500);
log('ORDER_MSG_IN_SIDE_TURN', upstreamCalls.some(c => c.body.includes('APP-1 派给你了')));

// api helper needs the backend token
const api = async (method, route, body) => {
  const r = await fetch(base + route, {
    method, headers: { Authorization: `Bearer ${LOCAL_TOKEN}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null; try { json = await r.json(); } catch {}
  return { status: r.status, body: json };
};
// Collect answers what happened: 200 collected / already; 409 collect_deferred
// (not idle yet, the hour restarted) or collect_in_flight means try again shortly.
const collectSide = async (id) => {
  let reply;
  for (let i = 0; i < 60; i++) {
    reply = await api('POST', `/api/side-windows/${id}/collect`);
    if (!['collect_deferred', 'collect_in_flight'].includes(reply.body?.code)) break;
    await sleep(500);
  }
  log('COLLECT_REPLY', reply.status, JSON.stringify(reply.body));
  return reply;
};

// step: collect the side, then push another order message — resume + deliver
await collectSide(sideId);
for (let i = 0; i < 60; i++) {
  const row = JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents.find(a => a.id === sideId);
  if (row?.side?.collected === true) break;
  await sleep(500);
}
log('SIDE_COLLECTED', JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents.find(a => a.id === sideId)?.side?.collected);
send('/api/group/events', { type: 'message', sender: 'home-test', room: 'test-room',
  content: '@Agent APP-1 驳回一条：补证据', order_id: 'APP-1', id: 'm-2',
  ts: new Date().toISOString() });
for (let i = 0; i < 80 && !upstreamCalls.some(c => c.body.includes('驳回一条')); i++) await sleep(500);
log('RESUMED_AND_DELIVERED', upstreamCalls.some(c => c.body.includes('驳回一条')),
  'collected-flag', JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents.find(a => a.id === sideId)?.side?.collected);
log('SIDE_COUNT', JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents.filter(a => a.side).length, '(still 1 — resume, no second open)');

// step: lower through the public endpoint; side1 stays awake and makes the workspace full.
log('SIDE_LIMIT_SET', JSON.stringify(await api('PUT', '/api/workspaces/ws/side-limit', { limit: 1 })));
send('/api/group/events', { type: 'message', sender: 'home-test', room: 'test-room',
  content: '@Agent APP-2 也给你：审一下', order_id: 'APP-2', id: 'm-3',
  ts: new Date().toISOString() });
let queued = [];
for (let i = 0; i < 60; i++) {
  const r = await api('GET', '/api/side-windows');
  queued = r.body?.queued || [];
  if (queued.some(q => q.thread === '主线乙')) break;
  await sleep(500);
}
log('QUEUED_VISIBLE', JSON.stringify(queued));
log('SIDE_COUNT_WHILE_QUEUED', JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents.filter(a => a.side).length, '(still 1 — full)');
// the parked row is on disk with the flag
const parked = JSON.parse(fs.readFileSync(path.join(dataDir, 'home-pending.json'), 'utf8')).pending;
log('PARKED_ON_DISK', parked.map(p => ({ w: p.windowId, diverting: p.diverting })));

// step: collect the side — the queued group opens the second side and drains
await collectSide(sideId);
let side2 = null;
for (let i = 0; i < 120; i++) {
  const rows = JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents;
  side2 = rows.find(a => a.side && a.side.parent === 'main' && a.id !== sideId);
  if (side2) break;
  await sleep(500);
}
log('SECOND_SIDE_OPENED', side2?.id, side2?.displayName);
for (let i = 0; i < 80 && !upstreamCalls.some(c => c.body.includes('APP-2 也给你')); i++) await sleep(500);
log('QUEUED_MSG_DELIVERED', upstreamCalls.some(c => c.body.includes('APP-2 也给你')));
for (let i = 0; i < 40; i++) {
  const r = await api('GET', '/api/side-windows');
  if (!(r.body?.queued || []).length) break;
  await sleep(500);
}
log('QUEUE_DRAINED', JSON.stringify((await api('GET', '/api/side-windows')).body?.queued || []));

// step: an order without a thread goes to the front window
send('/api/group/events', { type: 'message', sender: 'home-test', room: 'test-room',
  content: '@Agent APP-404 这条没挂线', order_id: 'APP-404', id: 'm-4',
  ts: new Date().toISOString() });
for (let i = 0; i < 80 && !upstreamCalls.some(c => c.body.includes('没挂线')); i++) await sleep(500);
log('THREADLESS_ORDER_TEXT_SEEN', upstreamCalls.some(c => c.body.includes('没挂线')));
log('SIDES_AFTER_THREADLESS', JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents.filter(a => a.side).length, '(still 2)');
log('THREADS_NOW', [...threads.keys()].join(' | '));

// step: plain mention — front window, no side
send('/api/group/events', { type: 'message', sender: 'human', room: 'test-room',
  content: '@Agent 普通人@喊你一声', id: 'm-5', ts: new Date().toISOString() });
for (let i = 0; i < 80 && !upstreamCalls.some(c => c.body.includes('普通人@喊你')); i++) await sleep(500);
log('PLAIN_MENTION_SEEN', upstreamCalls.some(c => c.body.includes('普通人@喊你')));
log('SIDES_AFTER_PLAIN', JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents.filter(a => a.side).length, '(still 2)');

log('HOMECALLS');
homeCalls.forEach((c, i) => log('HC' + i, c.method, c.url));
ctx.manager.destroyAll();
ctx.homeBridge?.destroy();
await new Promise(r => backend.close(r));
upstream.close(); home.close();
  process.exit(0);
}
main().catch(e => { console.error(e); process.exit(1); });
