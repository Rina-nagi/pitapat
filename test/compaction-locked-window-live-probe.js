const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { build } = require('../src/server');
const { normalizeAgent } = require('../src/config');

const TOKEN = 'wash-lock-isolated-token';
const PI_CLI = path.resolve(
  __dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
);
const OPENING = fs.readFileSync(path.resolve(__dirname, '../kit/seat/opening-message.md'), 'utf8');

function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

function textResponse(res, id, text, promptTokens = 64) {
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
      choices: [{ index: 0, delta: { role: 'assistant', content: `step-${number}` }, finish_reason: null }] },
    { id, object: 'chat.completion.chunk', model: 'fake-1', choices: [{
      index: 0, delta: { tool_calls: [{ index: 0, id: `${id}-call`, type: 'function',
        function: { name: 'read', arguments: JSON.stringify({ path: 'probe.txt' }) } }] },
      finish_reason: null,
    }] },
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
      index: 0, delta: { tool_calls: [{ index: 0, id: `${id}-write`, type: 'function',
        function: { name: 'write', arguments: args } }] }, finish_reason: null,
    }] },
    { id, object: 'chat.completion.chunk', model: 'fake-1',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    { id, object: 'chat.completion.chunk', model: 'fake-1', choices: [],
      usage: { prompt_tokens: 64, completion_tokens: 5, total_tokens: 69 } },
  ]);
}

function messageText(message) {
  if (typeof message?.content === 'string') return message.content;
  return (message?.content || []).filter(block => block.type === 'text')
    .map(block => block.text).join('\n');
}

function lastUser(body) {
  return [...(body.messages || [])].reverse().find(message => message.role === 'user');
}

async function waitUntil(predicate, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function reportLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function sessionRows(directory) {
  return fs.readdirSync(directory).filter(name => name.endsWith('.jsonl')).map(name => {
    const rows = fs.readFileSync(path.join(directory, name), 'utf8').trim().split('\n')
      .filter(Boolean).map(line => JSON.parse(line));
    return { name, id: rows.find(row => row.type === 'session')?.id, rows };
  });
}

function writeEvidence(name, state) {
  const directory = process.env.WASH_LOCK_EVIDENCE_DIR;
  if (!directory) return;
  fs.mkdirSync(directory, { recursive: true });
  const sessions = sessionRows(state.sessionDir).map(file => ({
    name: file.name, id: file.id,
    tail: file.rows.slice(-12).map(row => ({
      type: row.type, role: row.message?.role, text: messageText(row.message).slice(0, 160),
      stopReason: row.message?.stopReason, errorMessage: row.message?.errorMessage,
    })),
  }));
  fs.writeFileSync(path.join(directory, `${name}.json`), `${JSON.stringify({
    piVersion: require(path.resolve(path.dirname(PI_CLI), '../../package.json')).version,
    requests: state.upstream.requests.map((request, index) => ({
      index: index + 1, at: request.at, kind: request.kind,
      roles: (request.body.messages || []).map(message => message.role),
      tail: (request.body.messages || []).slice(-4).map(message => ({
        role: message.role, text: messageText(message).slice(0, 160),
      })),
    })),
    reports: reportLines(state.reportFile),
    events: state.events.map(event => ({ at: event.at, name: event.name,
      phase: event.value?.phase, kind: event.value?.kind,
      agent: event.value?.agent, reason: event.value?.reason })),
    logs: state.logs.filter(row => /交接预写|wash failure|换窗/.test(row.message || '')),
    status: state.status,
    sessions,
  }, null, 2)}\n`);
}

async function fakeUpstream(t, root, mode) {
  const state = { requests: [], runtime: null, mode, fixed: false };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { raw += chunk; });
    req.on('end', async () => {
      const body = JSON.parse(raw);
      const user = messageText(lastUser(body));
      const serialized = JSON.stringify(body);
      const record = { body, user, at: new Date().toISOString(), kind: 'other' };
      state.requests.push(record);
      const id = `wash-lock-${state.requests.length}`;
      if (user.includes('要换新会话了') || user.includes('交接没写成')) {
        const target = user.match(/存到[： ](.+?)(?:。|$)/)?.[1]
          || user.match(/存到 (.+?)。上一份/)?.[1];
        const wrote = (body.messages || []).some(message => message.role === 'tool'
          && String(message.tool_call_id || '').includes('-write'));
        const locked = state.runtime?.washLocked?.() === true;
        if (mode !== 'manual' && !locked && !state.fixed) {
          record.kind = 'prewrite-failed';
          res.writeHead(500, { 'content-type': 'text/plain' });
          res.end('isolated prewrite failure');
        } else if (mode === 'both-fail' && !state.fixed) {
          record.kind = 'fallback-no-file';
          textResponse(res, id, 'did not write a file');
        } else if (target && !wrote) {
          record.kind = 'fallback-write';
          writeResponse(res, id, target);
        } else {
          record.kind = 'fallback-done';
          textResponse(res, id, 'handoff done');
        }
        return;
      }
      if (serialized.includes('上下文快满了') || (body.messages || []).some(message => message.role === 'system'
          && messageText(message).includes('context summarization assistant'))) {
        record.kind = 'pi-summary-prewrite';
        textResponse(res, id, '# Pi summary\n\n## 手上的事·详情\ncontinue');
        return;
      }
      if (user.includes(OPENING.trim().slice(0, 24))) {
        record.kind = 'opening';
        textResponse(res, id, 'opening received');
        return;
      }
      if (user.includes('WASH-LOCK-MULTISTEP')) {
        const tools = (body.messages || []).filter(message => message.role === 'tool').length;
        record.kind = `work-${tools + 1}`;
        if (tools === 0) toolResponse(res, id, 1, 175_000);
        else if (tools === 1) toolResponse(res, id, 2, 180_000);
        else {
          await waitUntil(() => state.runtime?.washLocked?.(), 'prewrite failure lock');
          toolResponse(res, id, tools + 1, 180_000);
        }
        return;
      }
      if (user.includes('WASH-LOCK-HIGH-SEED')) {
        record.kind = 'high-seed';
        textResponse(res, id, 'high seed complete', 175_000);
        return;
      }
      if (user.includes('WASH-LOCK-SEED')) {
        record.kind = 'seed';
        textResponse(res, id, 'seed complete', 20_000);
        return;
      }
      if (user.includes('WASH-LOCK-HUMAN-DM')) {
        record.kind = 'human-dm';
        textResponse(res, id, 'human dm entered the old session');
        return;
      }
      if (user.includes('WASH-LOCK-BLOCKED-GROUP')) {
        record.kind = 'blocked-group';
        textResponse(res, id, 'group delivered after unlock');
        return;
      }
      record.kind = 'other';
      textResponse(res, id, 'ok');
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  state.url = `http://127.0.0.1:${server.address().port}/v1`;
  let closed = false;
  state.close = () => new Promise(resolve => {
    if (closed) { resolve(); return; }
    closed = true;
    if (server.closeAllConnections) server.closeAllConnections();
    server.close();
    resolve();
  });
  return state;
}

function configs(root, upstream, autoWash = { enabled: true, by: 'tokens', limit: 185_000 }) {
  const workDir = path.join(root, 'worker');
  const mainDir = path.join(root, 'main');
  const sessionDir = path.join(root, 'sessions');
  const agentDir = path.join(root, 'pi-agent');
  const reportFile = path.join(root, 'main-reports.jsonl');
  for (const directory of [workDir, mainDir, sessionDir, agentDir,
    path.join(root, 'pi-home'), path.join(root, 'pi-tmp')]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  fs.writeFileSync(path.join(workDir, 'probe.txt'), 'probe-result\n');
  fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers: {
    fake: { baseUrl: upstream.url, api: 'openai-completions', apiKey: 'fake-key',
      models: [{ id: 'fake-1', contextWindow: 200_000, maxTokens: 200_000 }] },
  } }));
  const raw = [
    { id: 'main', displayName: '主窗', workspace: 'main-ws', transport: 'local',
      runner: 'exec', workDir: mainDir,
      exec: { command: '/usr/bin/true', args: [] } },
    { id: 'worker', displayName: '现场鼠', workspace: 'worker-ws', transport: 'local',
      runner: 'pi', permissions: 'never', workDir, localMcp: false, kimiCu: false,
      autoWash,
      pi: { provider: 'fake', model: 'fake-1', sessionDir, extensions: [], args: ['--no-skills'],
        command: [process.execPath, PI_CLI], env: {
          HOME: path.join(root, 'pi-home'), TMPDIR: path.join(root, 'pi-tmp'),
          PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PI_TELEMETRY: '0',
          PI_SKIP_VERSION_CHECK: '1',
        } },
    },
  ];
  return { raw, agents: raw.map(normalizeAgent), workDir, sessionDir, reportFile };
}

async function backend(root, setup) {
  const tokenFile = path.join(root, 'auth.json');
  const agentsFile = path.join(root, 'agents.json');
  const workspaces = [{ id: 'main-ws', name: 'Main' }, { id: 'worker-ws', name: 'Worker' }];
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: setup.raw }, null, 2));
  fs.writeFileSync(path.join(root, 'main-agent.json'), JSON.stringify({ workspace: 'main-ws' }));
  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(root, 'test.db'),
    archivePath: path.join(root, 'archive.jsonl'), tokenFile, workspaces,
    projectsDir: path.join(root, 'projects'), projectDiscoveryFile: path.join(root, 'project-discovery.json'),
    claudeAccountsDir: path.join(root, 'claude-accounts'),
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
  };
  const ctx = build({ config, agents: setup.agents, roster: setup.raw, agentsFile });
  const sendBackgroundMessage = ctx.manager.sendBackgroundMessage.bind(ctx.manager);
  ctx.manager.sendBackgroundMessage = (id, message, options) => {
    if (id === 'main' && options?.caller === 'wash-failure') {
      fs.appendFileSync(setup.reportFile, `${JSON.stringify(message)}\n`);
      return Promise.resolve({ text: '' });
    }
    return sendBackgroundMessage(id, message, options);
  };
  const server = http.createServer(ctx.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, route, body) => {
    const response = await fetch(base + route, { method,
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    if (ctx.browserMcp) ctx.browserMcp.destroy();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    if (ctx.browserClient) ctx.browserClient.destroy();
    ctx.nudger.stop();
    ctx.lifetick.stop();
    ctx.telegram.destroy();
    ctx.homeBridge?.destroy();
    ctx.manager.destroyAll();
    ctx.logbook.close();
    ctx.store.close();
    if (server.closeAllConnections) server.closeAllConnections();
    server.close();
  };
  return { ctx, call, close };
}

function observe(manager) {
  const events = [];
  const logs = [];
  for (const name of ['wash', 'flow', 'failure', 'done', 'session']) {
    manager.on(name, value => events.push({ at: new Date().toISOString(), name, value }));
  }
  manager.on('log', value => logs.push(value));
  return { events, logs };
}

function fixtureRoot(_t, label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `wash-lock-${label}-`));
}

test('live probe: failed fork stops between steps, foreground succeeds, reports twice and drains queue', async t => {
  const root = fixtureRoot(t, 'success');
  const upstream = await fakeUpstream(t, root, 'fallback-success');
  const setup = configs(root, upstream);
  const live = await backend(root, setup);
  t.after(async () => { await live.close(); await upstream.close();
    fs.rmSync(root, { recursive: true, force: true }); });
  const seen = observe(live.ctx.manager);
  const runtime = live.ctx.manager.runtime('worker');
  upstream.runtime = runtime;
  const oldLocal = runtime.ensureLocalSession();
  await runtime.send('WASH-LOCK-SEED', { source: 'dm', caller: 'dm' });
  const work = runtime.send('WASH-LOCK-MULTISTEP', { source: 'dm', caller: 'dm' });
  await waitUntil(() => runtime.washLocked(), 'wash lock');
  assert.equal(runtime.state, 'busy');
  const queued = live.ctx.manager.sendBackgroundMessage('worker', 'WASH-LOCK-BLOCKED-GROUP', {
    showReply: true, caller: 'group:bridge',
  });
  const stopped = await work;
  assert.match(stopped.text, /step-/);
  try {
    await waitUntil(() => seen.events.some(event => event.name === 'wash'
      && ['done', 'skipped'].includes(event.value.phase)), 'foreground wash outcome');
  } catch (error) {
    error.message += `; requests=${JSON.stringify(upstream.requests.map(request => ({
      kind: request.kind, user: request.user.slice(0, 120), locked: runtime.washLocked(),
    })))}`;
    throw error;
  }
  assert.deepEqual(seen.events.filter(event => event.name === 'wash').map(event => ({
    phase: event.value.phase, reason: event.value.reason,
  })).at(-1), { phase: 'done', reason: undefined });
  const queuedResult = await Promise.race([queued, new Promise((_, reject) => setTimeout(() => {
    reject(new Error(`queued group did not drain: ${JSON.stringify({
      status: runtime.status(), queue: runtime.queue.map(job => ({ message: job.message, opts: job.opts })),
      requests: upstream.requests.map(request => request.kind),
    })}`));
  }, 5_000))]);
  assert.equal(queuedResult.text, 'group delivered after unlock');
  await waitUntil(() => reportLines(setup.reportFile).length === 2, 'two main-agent reports');
  const reports = reportLines(setup.reportFile);
  assert.match(reports[0], /^【壳子报的，不是 现场鼠 自己说的】/);
  assert.match(reports[0], /prewrite_/);
  assert.match(reports[1], /自己写交接、换窗成了/);
  assert.equal(runtime.washLocked(), false);
  assert.notEqual(runtime.localSessionId, oldLocal);
  const opening = upstream.requests.findIndex(request => request.kind === 'opening');
  const queuedRequest = upstream.requests.findIndex(request => request.kind === 'blocked-group');
  assert.ok(opening >= 0 && queuedRequest > opening);
  assert.equal(JSON.stringify(upstream.requests[opening].body).includes('This operation was aborted'), false);
  assert.equal(seen.events.some(event => event.name === 'flow'
    && /This operation was aborted/.test(event.value.text || '')), false);
  writeEvidence('fork-failed-foreground-succeeded', { upstream, sessionDir: setup.sessionDir,
    reportFile: setup.reportFile, ...seen, status: runtime.status() });
});

test('live probe: both paths fail, only DM enters, restart stays locked, retry succeeds', async t => {
  const root = fixtureRoot(t, 'retry');
  const upstream = await fakeUpstream(t, root, 'both-fail');
  const setup = configs(root, upstream);
  let live = await backend(root, setup);
  const closes = [live.close];
  t.after(async () => { for (const close of closes.reverse()) await close();
    await upstream.close(); fs.rmSync(root, { recursive: true, force: true }); });
  let seen = observe(live.ctx.manager);
  let runtime = live.ctx.manager.runtime('worker');
  upstream.runtime = runtime;
  const oldLocal = runtime.ensureLocalSession();
  await runtime.send('WASH-LOCK-SEED', { source: 'dm', caller: 'dm' });
  await runtime.send('WASH-LOCK-MULTISTEP', { source: 'dm', caller: 'dm' });
  await waitUntil(() => runtime.washFailure()?.stage === 'fallback_failed', 'failed foreground fallback');
  await waitUntil(() => reportLines(setup.reportFile).length === 2, 'first and third reports');
  const heldGroup = live.ctx.manager.sendBackgroundMessage('worker', 'WASH-LOCK-BLOCKED-GROUP', {
    showReply: true, caller: 'group:bridge',
  });
  heldGroup.catch(() => {});
  const dm = await runtime.send('WASH-LOCK-HUMAN-DM', { source: 'dm', caller: 'dm' });
  assert.equal(dm.text, 'human dm entered the old session');
  assert.equal(upstream.requests.some(request => request.kind === 'blocked-group'), false);
  assert.equal(runtime.queue.some(job => job.message === 'WASH-LOCK-BLOCKED-GROUP'), true);
  const beforeRestart = { ...seen, status: runtime.status() };
  await live.close();

  live = await backend(root, setup);
  closes.push(live.close);
  seen = observe(live.ctx.manager);
  assert.equal(live.ctx.manager.instances.size, 0);
  assert.equal(live.ctx.manager.status().worker.washLocked, true);
  runtime = live.ctx.manager.runtime('worker');
  upstream.runtime = runtime;
  assert.equal(runtime.washFailure().stage, 'fallback_failed');
  upstream.fixed = true;
  const response = await live.call('POST', '/api/agents/worker/session/new', {});
  assert.equal(response.status, 200);
  assert.equal(response.body.washed, true);
  assert.equal(runtime.washLocked(), false);
  assert.notEqual(runtime.localSessionId, oldLocal);
  await waitUntil(() => reportLines(setup.reportFile).length === 3, 'retry success report');
  writeEvidence('both-failed-restart-retry', { upstream, sessionDir: setup.sessionDir,
    reportFile: setup.reportFile, events: [...beforeRestart.events, ...seen.events],
    logs: [...beforeRestart.logs, ...seen.logs], status: runtime.status() });
});

test('live probe: stopped Pi session/new resolves the ledger session file', async t => {
  const root = fixtureRoot(t, 'stopped');
  const upstream = await fakeUpstream(t, root, 'manual');
  const initial = configs(root, upstream, { enabled: false, by: 'tokens', limit: 185_000 });
  let live = await backend(root, initial);
  const closes = [live.close];
  t.after(async () => { for (const close of closes.reverse()) await close();
    await upstream.close(); fs.rmSync(root, { recursive: true, force: true }); });
  let runtime = live.ctx.manager.runtime('worker');
  upstream.runtime = runtime;
  await runtime.send('WASH-LOCK-HIGH-SEED', { source: 'dm', caller: 'dm' });
  const oldSession = runtime.sessionId;
  assert.ok(oldSession);
  await live.close();

  const enabled = configs(root, upstream, { enabled: true, by: 'tokens', limit: 185_000 });
  live = await backend(root, enabled);
  closes.push(live.close);
  const seen = observe(live.ctx.manager);
  assert.equal(live.ctx.manager.instances.size, 0);
  runtime = live.ctx.manager.runtime('worker');
  upstream.runtime = runtime;
  assert.equal(runtime.proc, null);
  assert.equal(runtime.currentSessionFile(), null);
  const response = await live.call('POST', '/api/agents/worker/session/new', {});
  assert.equal(response.status, 200);
  assert.equal(response.body.washed, true);
  assert.notEqual(runtime.sessionId, oldSession);
  assert.equal(seen.logs.some(row => /session tail unavailable|准备阶段/.test(row.message || '')), false);
  assert.equal(reportLines(enabled.reportFile).length, 0);
  writeEvidence('c001-stopped-pi-session-new', { upstream, sessionDir: enabled.sessionDir,
    reportFile: enabled.reportFile, ...seen, status: runtime.status() });
});
