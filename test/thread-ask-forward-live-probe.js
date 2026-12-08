// Isolated live probe for thread ask forwarding. Not part of npm test (the suite runs *.test.js).
// It starts the real backend and a real Pi runner process against a fake home server,
// then calls thread_ask/thread_close through that runner's generated MCP credential.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'thread-ask-forward-'));
const data = path.join(root, 'data');
const work = path.join(root, 'work');
const bin = path.join(root, 'bin');
const serverToken = 'thread-ask-local-token';
const homeToken = 'thread-ask-home-token';
const port = Number(process.env.THREAD_ASK_PORT || 19393);
const base = `http://127.0.0.1:${port}`;
const children = [];
const records = [];

for (const directory of [data, work, bin]) fs.mkdirSync(directory, { recursive: true });
fs.writeFileSync(path.join(data, 'auth.json'), JSON.stringify({ token: serverToken }), { mode: 0o600 });
fs.writeFileSync(path.join(data, 'home-token.json'), JSON.stringify({ token: homeToken }), { mode: 0o600 });
fs.writeFileSync(path.join(bin, 'fake-pi.sh'), `#!/bin/bash
while IFS= read -r line; do
  case "$line" in
    *'"get_state"'*) echo '{"type":"response","command":"get_state","success":true,"data":{"sessionId":"thread-ask-pi-session","isStreaming":false}}' ;;
    *'"prompt"'*) echo '{"type":"message_end","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"ready"}]}}'; echo '{"type":"agent_settled"}' ;;
  esac
done
`, { mode: 0o755 });

function ask(id = 'ask-live', state = 'open') {
  return {
    id, thread: '现场线', project: 'app', text: '选哪条', asked_by: 'home-pi',
    asked_at: '2026-10-22T00:00:00Z', asked_at_estimated: false,
    order_id: 'APP-1', state, reply: null, closed: null,
  };
}

const fakeHome = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    let body = null;
    try { body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null; } catch {}
    if (req.headers.authorization !== `Bearer ${homeToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end('{"error":"unauthorized"}');
      return;
    }
    if (req.method === 'POST' && /^\/api\/threads\/[^/]+\/asks$/.test(req.url)) {
      records.push({ method: req.method, path: req.url, who: body.who });
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ask: { ...ask(), asked_by: body.who, text: body.text, order_id: body.order } }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/asks/ask-live/reply') {
      records.push({ method: req.method, path: req.url, to: body.to });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ask: { ...ask('ask-live', 'replied'), reply: { ...body, at: '2026-10-22T00:01:00Z' } },
        undelivered: ['offline-window'],
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/asks/ask-live/close') {
      records.push({ method: req.method, path: req.url, who: body.who });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ask: { ...ask('ask-live', 'closed'), closed: { by: body.who, decision: body.decision, at: '2026-10-22T00:02:00Z' } },
        order: { id: 'APP-1', resumed: true },
      }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":"not_found"}');
  });
});

function writeConfig(homeUrl) {
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({
    host: '127.0.0.1', port, dbPath: path.join(data, 'mousecrew.db'),
    archivePath: path.join(data, 'archive.jsonl'), projectsDir: path.join(data, 'projects'),
    tokenFile: path.join(data, 'auth.json'), nudge: { enabled: false }, delivery: {},
    contextWatch: { enabled: false }, notify: { type: 'none' }, remoteBridge: { enabled: false },
  }));
  fs.writeFileSync(path.join(data, 'home-bridge.json'), JSON.stringify({
    privateUrl: homeUrl, publicUrl: homeUrl, tokenFile: './home-token.json',
  }));
  fs.writeFileSync(path.join(data, 'agents.json'), JSON.stringify({ agents: [{
    id: 'pi-live', displayName: 'Pi Live', transport: 'local', runner: 'pi',
    workDir: work, permissions: 'never', kimiCu: false,
    homeIdentity: { id: 'home-pi', aliases: ['fixture'] },
    pi: { provider: 'fixture', model: 'fixture', command: [path.join(bin, 'fake-pi.sh')], extensions: [], args: [] },
  }] }));
}

function startBackend() {
  const child = spawn(process.execPath, [path.join(__dirname, 'live-logbook-server.js'), root], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => { if (chunk.toString().includes('LIVE-READY')) resolve(); });
    child.on('exit', code => reject(new Error(`backend exited ${code}: ${stderr.slice(-1000)}`)));
    setTimeout(() => reject(new Error(`backend did not start: ${stderr.slice(-1000)}`)), 20_000).unref();
  });
  return { child, ready };
}

async function call(route, { method = 'GET', body, token = serverToken, agent } = {}) {
  const response = await fetch(base + route, {
    method,
    headers: {
      Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
      ...(agent ? { 'X-Mousecrew-Agent': agent } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

function generatedPiConfig() {
  const mcpRoot = path.join(data, 'mcp');
  const processDirectory = fs.readdirSync(mcpRoot).map(name => path.join(mcpRoot, name))
    .find(file => fs.statSync(file).isDirectory());
  return JSON.parse(fs.readFileSync(path.join(processDirectory, 'pi-live-pi.json'), 'utf8'));
}

function show(label, value) {
  console.log(`\n=== ${label} ===\n${JSON.stringify(value, null, 2)}`);
}

async function main() {
  await new Promise(resolve => fakeHome.listen(0, '127.0.0.1', resolve));
  const homeUrl = `http://127.0.0.1:${fakeHome.address().port}`;
  writeConfig(homeUrl);
  const backend = startBackend();
  await backend.ready;

  const health = await call('/healthz');
  const wake = await call('/api/agent/pi-live/chat', { method: 'POST', body: { message: 'start live MCP' } });
  if (wake.status !== 200) throw new Error(`Pi window did not start: ${JSON.stringify(wake)}`);
  const piConfig = generatedPiConfig();
  const crew = piConfig.mcpServers.mousecrew_crew;
  const processToken = crew.headers.Authorization.slice('Bearer '.length);
  const client = new Client({ name: 'thread-ask-forward-live', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(crew.url), {
    requestInit: { headers: crew.headers },
  }));

  const asked = await client.callTool({
    name: 'thread_ask', arguments: { name: '现场线', text: '选哪条', order: 'APP-1' },
  });
  const replied = await call('/api/asks/ask-live/reply', {
    method: 'POST', body: { to: 'home-pi', cc: [], text: '选第一条' },
  });
  const scopedReply = await call('/api/asks/ask-live/reply', {
    method: 'POST', token: processToken, agent: 'pi-live',
    body: { to: 'home-pi', cc: [], text: 'must fail' },
  });
  const closed = await client.callTool({
    name: 'thread_close', arguments: { id: 'ask-live', decision: '选第一条' },
  });

  show('health', { status: health.status, threadAsks: health.body.capabilities.includes('thread-asks') });
  show('1 ask from Pi MCP', JSON.parse(asked.content[0].text));
  show('2 desktop reply', replied);
  show('3 Pi reply refused', scopedReply);
  show('4 close from Pi MCP', JSON.parse(closed.content[0].text));
  show('fake home records', records);

  const ok = health.status === 200 && health.body.capabilities.includes('thread-asks')
    && JSON.parse(asked.content[0].text).ask.asked_by === 'home-pi'
    && replied.body.undelivered[0] === 'offline-window'
    && scopedReply.status === 403
    && JSON.parse(closed.content[0].text).order.resumed === true
    && records.length === 3
    && records[0].who === 'home-pi' && records[1].to === 'home-pi' && records[2].who === 'home-pi';
  const summaryFile = path.join(root, 'summary.json');
  fs.writeFileSync(summaryFile, JSON.stringify({
    health: { status: health.status, threadAsks: health.body.capabilities.includes('thread-asks') },
    asked: JSON.parse(asked.content[0].text), replied, scopedReply,
    closed: JSON.parse(closed.content[0].text), records, ok,
  }, null, 2));
  console.log(`\nSUMMARY ${summaryFile}`);
  await client.close();
  await new Promise(resolve => {
    backend.child.once('exit', resolve);
    backend.child.kill('SIGTERM');
    setTimeout(resolve, 2_000).unref();
  });
  fakeHome.closeAllConnections?.();
  await new Promise(resolve => fakeHome.close(resolve));
  console.log(ok ? '\nLIVE-OK' : '\nLIVE-FAIL');
  process.exitCode = ok ? 0 : 1;
}

function sweep() {
  for (const child of children) { try { child.kill('SIGKILL'); } catch {} }
  fakeHome.closeAllConnections?.();
  try { fakeHome.close(); } catch {}
}

process.on('exit', sweep);
process.on('uncaughtException', error => { console.error('LIVE-FAIL', error); sweep(); process.exit(1); });
main().catch(error => { console.error('LIVE-FAIL', error); sweep(); process.exit(1); });
