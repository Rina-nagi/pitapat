// Locked+claimed live probe (manual, not part of npm test).
//
// The backend-under-test runs in a CHILD process so that when its event loop
// starves (the bug this order fixes), the observation loop — /healthz timing,
// the timeout clock, CPU sampling — lives in the parent and cannot freeze with
// it. On the unpatched build every /healthz fetch times out while the child pins
// a core; on the fixed build it answers 30/30 in single-digit ms, the wash retry
// unlocks the window, and the held group message drains into the new session.
//
// Usage: node --test test/compaction-claimed-window-live-probe.js  (run from a candidate or base tree)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CHILD = String.raw`
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { build } = require('CHILD_TREE/src/server');
const { normalizeAgent } = require('CHILD_TREE/src/config');

const TOKEN = 'wash-claim-live';
const PI_CLI = 'CHILD_TREE/desktop/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js';

function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of events) res.write('data: ' + JSON.stringify(event) + '\n\n');
  res.write('data: [DONE]\n\n');
  res.end();
}
function textResponse(res, id, text, promptTokens) {
  promptTokens = promptTokens || 64;
  sse(res, [
    { id, object: 'chat.completion.chunk', model: 'fake-1',
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
    { id, object: 'chat.completion.chunk', model: 'fake-1',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    { id, object: 'chat.completion.chunk', model: 'fake-1', choices: [],
      usage: { prompt_tokens: promptTokens, completion_tokens: 5, total_tokens: promptTokens + 5 } },
  ]);
}
function toolResponse(res, id, number, promptTokens) {
  sse(res, [
    { id, object: 'chat.completion.chunk', model: 'fake-1',
      choices: [{ index: 0, delta: { content: 'step-' + number }, finish_reason: null }] },
    { id, object: 'chat.completion.chunk', model: 'fake-1', choices: [{
      index: 0, delta: { tool_calls: [{ index: 0, id: id + '-call', type: 'function',
        function: { name: 'read', arguments: JSON.stringify({ path: 'probe.txt' }) } }] },
      finish_reason: null }] },
    { id, object: 'chat.completion.chunk', model: 'fake-1',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    { id, object: 'chat.completion.chunk', model: 'fake-1', choices: [],
      usage: { prompt_tokens: promptTokens, completion_tokens: 5, total_tokens: promptTokens + 5 } },
  ]);
}
function writeResponse(res, id, target) {
  const args = JSON.stringify({ path: target,
    content: '# Isolated handoff\n\n## 手上的事·详情\ncontinue safely' });
  sse(res, [
    { id, object: 'chat.completion.chunk', model: 'fake-1', choices: [{
      index: 0, delta: { tool_calls: [{ index: 0, id: id + '-write', type: 'function',
        function: { name: 'write', arguments: args } }] }, finish_reason: null }] },
    { id, object: 'chat.completion.chunk', model: 'fake-1',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    { id, object: 'chat.completion.chunk', model: 'fake-1', choices: [],
      usage: { prompt_tokens: 64, completion_tokens: 5, total_tokens: 69 } },
  ]);
}
function messageText(message) {
  if (typeof message && message.content === 'string') return message.content;
  if (message && typeof message.content === 'string') return message.content;
  return ((message && message.content) || []).filter(b => b.type === 'text')
    .map(b => b.text).join('\n');
}
function lastUser(body) {
  return [...(body.messages || [])].reverse().find(m => m.role === 'user');
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wash-claim-live-'));
  const upstream = { requests: [], runtime: null, fixed: false };
  const up = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', c => { raw += c; });
    req.on('end', async () => {
      const body = JSON.parse(raw);
      const user = messageText(lastUser(body));
      const record = { user: (user || '').slice(0, 80), kind: 'other' };
      upstream.requests.push(record);
      const id = 'r' + upstream.requests.length;
      if ((user || '').includes('要换新会话了') || (user || '').includes('交接没写成')) {
        const target = (user || '').match(/存到[： ](.+?)(?:。|$)/);
        const wrote = (body.messages || []).some(m => m.role === 'tool'
          && String(m.tool_call_id || '').includes('-write'));
        if (!upstream.fixed) {
          record.kind = 'handoff-no-file';
          textResponse(res, id, 'did not write a file');
        } else if (target && !wrote) {
          record.kind = 'handoff-write';
          writeResponse(res, id, target[1]);
        } else {
          record.kind = 'handoff-done';
          textResponse(res, id, 'handoff done');
        }
        return;
      }
      if ((user || '').includes('WASH-CLAIM-MULTISTEP')) {
        const tools = (body.messages || []).filter(m => m.role === 'tool').length;
        record.kind = 'work-' + (tools + 1);
        if (tools < 2) { toolResponse(res, id, tools + 1, 180000); return; }
        const deadline = Date.now() + 30000;
        while (!(upstream.runtime && upstream.runtime.washLocked && upstream.runtime.washLocked())) {
          if (Date.now() > deadline) break;
          await new Promise(r => setTimeout(r, 10));
        }
        toolResponse(res, id, tools + 1, 185000);
        return;
      }
      if ((user || '').includes('WASH-CLAIM-SEED')) { record.kind = 'seed'; textResponse(res, id, 'seed', 20000); return; }
      if ((user || '').includes('WASH-CLAIM-HELD-GROUP')) { record.kind = 'held-group'; textResponse(res, id, 'held group delivered after retry'); return; }
      textResponse(res, id, 'ok');
    });
  });
  await new Promise(r => up.listen(0, '127.0.0.1', r));
  const upUrl = 'http://127.0.0.1:' + up.address().port + '/v1';

  const workDir = path.join(root, 'worker');
  const mainDir = path.join(root, 'main');
  const sessionDir = path.join(root, 'sessions');
  const agentDir = path.join(root, 'pi-agent');
  const reportFile = path.join(root, 'main-reports.jsonl');
  for (const d of [workDir, mainDir, sessionDir, agentDir,
    path.join(root, 'pi-home'), path.join(root, 'pi-tmp')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(workDir, 'probe.txt'), 'probe-result\n');
  fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers: {
    fake: { baseUrl: upUrl, api: 'openai-completions', apiKey: 'fake-key',
      models: [{ id: 'fake-1', contextWindow: 200000, maxTokens: 200000 }] } } }));
  const raw = [
    { id: 'main', displayName: 'main', workspace: 'main-ws', transport: 'local',
      runner: 'exec', workDir: mainDir, exec: { command: '/usr/bin/true', args: [] } },
    { id: 'worker', displayName: 'worker', workspace: 'worker-ws', transport: 'local',
      runner: 'pi', permissions: 'never', workDir, localMcp: false, kimiCu: false,
      autoWash: { enabled: true, by: 'tokens', limit: 185000 },
      pi: { provider: 'fake', model: 'fake-1', sessionDir, extensions: [], args: ['--no-skills'],
        command: [process.execPath, PI_CLI], env: {
          HOME: path.join(root, 'pi-home'), TMPDIR: path.join(root, 'pi-tmp'),
          PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PI_TELEMETRY: '0',
          PI_SKIP_VERSION_CHECK: '1' } } },
  ];
  const tokenFile = path.join(root, 'auth.json');
  const agentsFile = path.join(root, 'agents.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces:
    [{ id: 'main-ws', name: 'Main' }, { id: 'worker-ws', name: 'Worker' }], agents: raw }, null, 2));
  fs.writeFileSync(path.join(root, 'main-agent.json'), JSON.stringify({ workspace: 'main-ws' }));
  const ctx = build({ config: {
    host: '127.0.0.1', port: 0, dbPath: path.join(root, 'test.db'),
    archivePath: path.join(root, 'archive.jsonl'), tokenFile,
    workspaces: [{ id: 'main-ws', name: 'Main' }, { id: 'worker-ws', name: 'Worker' }],
    projectsDir: path.join(root, 'projects'),
    projectDiscoveryFile: path.join(root, 'project-discovery.json'),
    claudeAccountsDir: path.join(root, 'claude-accounts'),
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
  }, agents: raw.map(normalizeAgent), roster: raw, agentsFile });
  const sendBackgroundMessage = ctx.manager.sendBackgroundMessage.bind(ctx.manager);
  ctx.manager.sendBackgroundMessage = (id, message, options) => {
    if (id === 'main' && options && options.caller === 'wash-failure') {
      fs.appendFileSync(reportFile, JSON.stringify(message) + '\n');
      return Promise.resolve({ text: '' });
    }
    return sendBackgroundMessage(id, message, options);
  };
  const server = http.createServer(ctx.app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const runtime = ctx.manager.runtime('worker');
  upstream.runtime = runtime;
  // Drive to both-attempts-failed: seed under the line, multistep over it; the
  // fork prewrite 500s upstream-free — wait, the fake upstream returns
  // 'did not write a file' text for the handoff turn so the self-write fails too.
  runtime.ensureLocalSession();
  await runtime.send('WASH-CLAIM-SEED', { source: 'dm', caller: 'dm' });
  const work = runtime.send('WASH-CLAIM-MULTISTEP', { source: 'dm', caller: 'dm' });
  const deadline = Date.now() + 60000;
  while (!(runtime.washFailure && runtime.washFailure() && runtime.washFailure().stage === 'fallback_failed')) {
    if (Date.now() > deadline) { console.log('ERR never reached fallback_failed'); process.exit(3); }
    await new Promise(r => setTimeout(r, 50));
  }
  work.catch(() => {});
  const held = sendBackgroundMessage('worker', 'WASH-CLAIM-HELD-GROUP',
    { showReply: true, caller: 'group:bridge' });
  held.catch(() => {});
  const oldLocal = runtime.localSessionId;
  const entry = runtime.sessions.find(e => e.sessionId === runtime.sessionId) || {};
  console.log('READY port=' + port + ' held=' + runtime.queue.length
    + ' locked=' + runtime.washLocked() + ' claimed=' + entry.autoWashAttempted);

  process.stdin.resume();
  process.stdin.on('data', async d => {
    const line = String(d).trim();
    if (line === 'FIX') { upstream.fixed = true; return; }
    if (line !== 'STATUS') return;
    // STATUS is the terminal assertion the parent could not make over HTTP:
    // unlocked, on a new session, and the held message actually delivered.
    let heldText = 'UNRESOLVED';
    try {
      heldText = (await Promise.race([held,
        new Promise((_, rej) => setTimeout(() => rej(new Error('held timeout')), 15000))])).text;
    } catch (e) { heldText = 'ERR:' + e.message; }
    console.log('STATUS locked=' + runtime.washLocked()
      + ' oldLocal=' + oldLocal + ' local=' + runtime.localSessionId
      + ' heldKind=' + (upstream.requests.find(r => r.kind === 'held-group') || {}).kind
      + ' heldText=' + heldText);
  });
}
main().catch(e => { console.log('ERR ' + e.message); process.exit(1); });
`;

function childSource(tree) {
  return CHILD.replaceAll('CHILD_TREE', tree);
}

async function waitFor(proc, marker, timeoutMs, buf) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (buf.text.includes(marker)) return;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error(`child never printed ${marker}; saw: ${buf.text.slice(-400)}`);
}

test('live probe (external observer): base freezes, fix answers 30x200 and retry drains', async t => {
  const { spawn, execFileSync } = require('node:child_process');
  const tree = path.resolve(__dirname, '..');
  // NOT detached: the child stays in this test's process group, so an outer
  // timeout/cancel that kills the group still reaps the backend AND its pi
  // CLI children. In-test cleanup walks the parent chain instead.
  const child = spawn(process.execPath, ['-e', childSource(tree)], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { HOME: process.env.HOME, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR },
  });
  const buf = { text: '' };
  child.stdout.on('data', d => { buf.text += d; process.stdout.write(String(d)); });
  child.stderr.on('data', d => { buf.text += d; process.stderr.write(String(d)); });

  const descendants = (root = child.pid) => {
    const all = [];
    const walk = pid => {
      let kids = '';
      try { kids = execFileSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' }).trim(); }
      catch { return; }
      for (const line of kids.split('\n').filter(Boolean)) {
        all.push(Number(line));
        walk(Number(line));
      }
    };
    walk(root);
    return all;
  };
  const treePids = () => [child.pid, ...descendants()];
  const treeCpuMs = () => treePids().reduce((sum, pid) => {
    try {
      const line = execFileSync('ps',
        ['-o', 'time=', '-p', String(pid)], { encoding: 'utf8' }).trim();
      const [min, rest] = line.split(':');
      const [sec, frac] = (rest || '0').split('.');
      return sum + Number(min) * 60_000 + Number(sec) * 1000 + Number(frac || 0) * 10;
    } catch { return sum; }
  }, 0);
  const reaped = () => descendants().length === 0 && child.exitCode !== null;
  const reap = () => {
    for (const pid of descendants().reverse()) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
    try { child.kill('SIGKILL'); } catch {}
    return reaped();
  };

  t.after(() => {
    if (!reaped()) {
      const ok = reap();
      t.diagnostic(`teardown reap: ${ok ? 'clean' : 'UNREAPED ' + JSON.stringify(descendants())}`);
    }
  });

  const match = await waitFor(child, 'READY port=', 90_000, buf)
    .then(() => buf.text.match(/READY port=(\d+) held=(\d+) locked=(\w+) claimed=(\w+)/));
  // Preconditions are assertions, not just log lines: the loop needs a locked,
  // claimed window with a queued message.
  assert.equal(match[2], '1', 'a group message is held in the queue');
  assert.equal(match[3], 'true', 'the window is wash-locked');
  assert.equal(match[4], 'true', 'the session already claimed the auto wash');
  const base = `http://127.0.0.1:${match[1]}`;

  // External observation: 30 one-second samples, each fetch capped at 2s by an
  // AbortController in THIS process — a frozen child cannot stall the clock.
  const cpuStart = treeCpuMs();
  const startedAt = Date.now();
  const samples = [];
  for (let i = 0; i < 30; i++) {
    const started = Date.now();
    const ac = new AbortController();
    const killer = setTimeout(() => ac.abort(), 2000);
    const probe = await fetch(`${base}/healthz`, { signal: ac.signal })
      .then(res => ({ status: res.status, ms: Date.now() - started }))
      .catch(() => ({ status: 'TIMEOUT', ms: Date.now() - started }));
    clearTimeout(killer);
    samples.push(probe);
    await new Promise(r => setTimeout(r, Math.max(0, 1000 - (Date.now() - started))));
  }
  const cpuMs = treeCpuMs() - cpuStart;
  const windowS = (Date.now() - startedAt) / 1000;
  const timeouts = samples.filter(s => s.status === 'TIMEOUT').length;
  console.log('healthz samples: ' + samples.map(s => `${s.status}@${s.ms}ms`).join(' '));
  console.log(`healthz summary: ok=${samples.length - timeouts} timeout=${timeouts}`);
  console.log(`child tree cpu: ${cpuMs}ms over ${windowS.toFixed(1)}s`
    + ` (avg ${(cpuMs / 1000 / windowS).toFixed(2)} cores, pids=${treePids().length})`);
  assert.equal(timeouts, 0, `/healthz timed out ${timeouts}/30 — backend starved`);
  assert.ok(samples.every(s => s.status === 200));
  assert.ok(cpuMs / 1000 / windowS < 0.2,
    `the idle locked window should burn no CPU; got ${(cpuMs / 1000 / windowS).toFixed(2)} cores`);

  // Press the real button; the fake upstream now writes the handoff.
  child.stdin.write('FIX\n');
  const res = await fetch(`${base}/api/agents/worker/session/new`, { method: 'POST',
    headers: { authorization: `Bearer ${'wash-claim-live'}` } });
  const body = await res.json();
  console.log('session/new ->', res.status, JSON.stringify(body));
  assert.equal(res.status, 200);
  assert.equal(body.washed, true);

  // Terminal state is read back from inside the child: unlocked, new session,
  // held message delivered with the right reply.
  buf.text = '';
  child.stdin.write('STATUS\n');
  await waitFor(child, 'STATUS locked=', 20_000, buf);
  const status = buf.text.match(/STATUS locked=(\w+) oldLocal=(\S+) local=(\S+) heldKind=(\S+) heldText=(.*)/);
  console.log('terminal status:', status ? status[0] : buf.text.slice(-200));
  assert.equal(status?.[1], 'false', 'the window unlocked after the retry');
  assert.notEqual(status?.[3], status?.[2], 'it lives on a new session');
  assert.equal(status?.[4], 'held-group', 'the held group request reached the upstream');
  assert.match(status?.[5] || '', /held group delivered after retry/);
});
