'use strict';

require('./clean-caller-env');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { normalizeAgent } = require('../src/config');
const { readSessionTailWithRepoPi } = require('./fixtures/pi-fixture');
const { AgentManager } = require('../src/lib/agent-manager');
const { createRosterStore } = require('../src/lib/roster-store');
const { createMouseReplacement } = require('../src/lib/mouse-replacement');
const { mouseConfigError } = require('../src/lib/window-entry');
const { createBrainSwitch } = require('../src/lib/brain-switch');
const washSession = require('../src/lib/session-wash');
const { currentSessionFile, readLatestHandoff } = require('../src/lib/session-handoff');
const { LogBook } = require('../src/lib/logbook');
const washDirectories = require('../kit/core/wash-dirs/washDirectories');
const { restrict, allow, errno } = require('./permission-fixture');
const { assertWindowsCommandExited, createWindowsProcessTracker, normalCommandTimeoutMs } = require('./windows-fake-command');
const createFixtureCommand = require('./fixture-command.cjs');
const { requestShutdown } = require('../src/lib/shutdown-request');
const { removeTempRoot } = require('./server-cli-fixture.cjs');
const acpHomeEnv = require('./fixtures/acp-home-env.cjs');

const legacyCli = String.raw`
const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline');
const [runner, root, markerFile, sessionId, record, phase] = process.argv.slice(2);
const say = row => process.stdout.write(JSON.stringify(row) + '\n');
const settings = () => JSON.parse(fs.readFileSync(markerFile, 'utf8'));
if (runner === 'claude') say({ type: 'system', subtype: 'init', session_id: sessionId });
readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.type === 'abort' || message.request?.subtype === 'interrupt') {
    if (runner === 'claude') say({ type: 'result', result: '', session_id: sessionId });
    else {
      say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [] } });
      say({ type: 'agent_settled' });
    }
    return;
  }
  if (runner === 'pi' && message.type === 'get_state') return say({ type: 'response', command: 'get_state',
    success: true, data: { sessionId, sessionFile: record, isStreaming: false,
      contextUsage: { tokens: settings().tokens ?? 120001, contextWindow: 200000 } } });
  if (runner === 'pi' && message.type === 'get_session_stats') return say({ type: 'response', id: message.id,
    command: 'get_session_stats', success: true, data: { sessionFile: record,
      contextUsage: { tokens: settings().tokens ?? 120001, contextWindow: 200000 } } });
  if (runner === 'pi' && message.type === 'fixture:wash-stop') {
    say({ type: 'extension_ui_request', method: 'notify',
      message: 'mousecrew-wash-stop:' + JSON.stringify({ phase: 'stop', turnIndex: 1, session: sessionId }) });
    say({ type: 'agent_settled' });
    return;
  }
  if (runner === 'claude' && message.type === 'fixture:self-wake') {
    say({ type: 'system', subtype: 'background_tasks_changed',
      tasks: [{ task_id: 'fixture-task', run_id: 'fixture-run', task_type: 'local_agent' }] });
    say({ type: 'system', subtype: 'task_notification', session_id: sessionId,
      task_id: 'fixture-task', run_id: 'fixture-run', status: 'completed', summary: 'done' });
    say({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
    say({ type: 'system', subtype: 'init', session_id: sessionId });
    say({ type: 'assistant', session_id: sessionId, message: { role: 'assistant',
      content: [{ type: 'text', text: 'self-wake-only' }],
      usage: { input_tokens: settings().tokens ?? 120001, output_tokens: 1 } } });
    say({ type: 'result', result: 'self-wake-only', session_id: sessionId,
      origin: { kind: 'task-notification', producer: 'session-task', runId: 'fixture-run' } });
    return;
  }
  const text = message.type === 'fixture:finish' ? 'finished'
    : message.type === 'prompt' ? message.message : message.type === 'user' ? message.message.content : null;
  if (typeof text !== 'string') return;
  fs.appendFileSync(path.join(root, 'legacy.jsonl'), JSON.stringify({ runner, text, phase, pid: process.pid }) + '\n');
  if (text === 'hold') {
    if (runner === 'claude') say({ type: 'assistant', session_id: sessionId, message: { role: 'assistant',
      content: [], usage: { input_tokens: settings().tokens ?? 120001, output_tokens: 0 } } });
    return;
  }
  if (phase === 'prewrite' && runner === 'pi') {
    const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8')).marker;
    if (runner === 'pi' && message.type === 'prompt') {
      say({ type: 'response', command: 'prompt', id: message.id, success: true, data: { disposition: 'started' } });
    }
    say({ type: 'agent_start' });
    say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text',
      text: ['## 正在做', marker, '## 不属于哪件事的话', '无', '## 手上还有', '无', '## 想到但没深入的', '无'].join('\n') }] } });
    return say({ type: 'agent_settled' });
  }
  const match = text.match(/存到[： ]+([^。\n]+\.md)/);
  if (match) {
    fs.mkdirSync(path.dirname(match[1]), { recursive: true });
    fs.writeFileSync(match[1], JSON.parse(fs.readFileSync(markerFile, 'utf8')).marker);
    const time = new Date(Date.now() + 1000); fs.utimesSync(match[1], time, time);
  } else fs.appendFileSync(record, JSON.stringify(runner === 'pi'
    ? { type: 'message', id: require('node:crypto').randomUUID(), parentId: null,
      message: { role: 'user', content: text } }
    : { type: 'user', uuid: require('node:crypto').randomUUID(), parentUuid: null,
      message: { role: 'user', content: text } }) + '\n');
  if (runner === 'claude') {
    say({ type: 'assistant', session_id: sessionId, message: { role: 'assistant',
      content: [{ type: 'text', text: 'legacy-ok' }],
      usage: { input_tokens: settings().tokens ?? 120001, output_tokens: 1 } } });
    say({ type: 'result', result: 'legacy-ok', session_id: sessionId,
      usage: { input_tokens: settings().tokens ?? 120001, output_tokens: 1 } });
  } else {
    say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
      content: [{ type: 'text', text: 'legacy-ok' }], usage: { input: settings().tokens ?? 120001, output: 1 } } });
    say({ type: 'agent_settled' });
  }
});
`;

function rows(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : [];
}
async function until(check, diagnostic = () => null) {
  for (let n = 0; n < 500; n++) {
    const value = check();
    if (value) return value;
    await delay(10);
  }
  assert.fail(`did not settle: ${JSON.stringify(diagnostic())}`);
}

async function stopOwner(owner) {
  if (!owner || owner.exitCode !== null || owner.signalCode !== null) return;
  const closed = once(owner, 'close');
  if (process.platform === 'win32'
    && await requestShutdown({ baseUrl: owner.shutdownUrl, token: owner.shutdownToken })) return closed;
  owner.kill('SIGTERM');
  return closed;
}

function fixture(t, { runner = 'acp', serviceDeps = {}, store, turnIdleMs = 60000, turnHardMs = 120000 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-handoff-'));
  const work = path.join(dir, 'work'), home = path.join(dir, 'home');
  fs.mkdirSync(work); fs.mkdirSync(home);
  const control = path.join(dir, 'control.json'), wire = path.join(dir, 'wire.jsonl');
  const script = path.join(dir, 'legacy.cjs');
  const command = createFixtureCommand(dir, 'kiro-cli', path.join(__dirname, 'fixtures/fake-acp-agent.js'));
  const cleanup = createWindowsProcessTracker(t, command);
  fs.writeFileSync(script, legacyCli);
  const marker = crypto.randomUUID();
  fs.writeFileSync(control, JSON.stringify({ model: 'fixture-current', window: 200000, percentage: 8.17, marker }));
  const acp = { provider: 'kiro', command, env: { ...acpHomeEnv(home), ACP_FIXTURE_CONTROL: control, ACP_FIXTURE_LOG: wire } };
  const pi = { provider: 'provider-a', model: 'fixture-model', command: [process.execPath],
    sessionDir: path.join(dir, 'pi-sessions'), extensions: [], args: [] };
  const row = { id: 'switcher', runner, transport: 'local', workDir: work, permissions: 'ask',
    claudeHome: path.join(dir, 'claude-home'), env: { HOME: home }, idleTimeoutMs: 60000,
    turnIdleMs, turnHardMs, ...(runner === 'acp' ? { acp } : {}),
    ...(runner === 'pi' ? { pi } : {}) };
  const agentsFile = path.join(dir, 'agents.json'), logbook = new LogBook(path.join(dir, 'logs'));
  const children = [], owners = [], events = [], flows = [], turns = [], washes = [];
  let manager, service;
  function fakeSpawn(binary, args, options) {
    let child;
    if (args.includes('auth') && args.includes('check')) {
      child = spawn(process.execPath, ['-e', 'console.log(JSON.stringify({status:"ready",provider:"provider-a",authType:"api_key"}))'], options);
    } else if (manager.get('switcher').runner === 'acp') child = spawn(binary, args, options);
    else {
      const rt = manager.runtime('switcher'), actor = rt.cfg.runner;
      const id = rt.sessionId || crypto.randomUUID();
      const record = currentSessionFile(fs, rt.cfg, rt) || (actor === 'pi'
        ? path.join(pi.sessionDir, `${id}.jsonl`)
        : path.join(row.claudeHome, 'projects', work.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`));
      if (!fs.existsSync(record)) {
        fs.mkdirSync(path.dirname(record), { recursive: true });
        fs.writeFileSync(record, JSON.stringify(actor === 'pi'
          ? { type: 'session', version: 3, id, cwd: work }
          : { type: 'user', uuid: 'first', parentUuid: null, message: { role: 'user', content: 'legacy-record' } }) + '\n');
      }
      child = spawn(process.execPath, [script, actor, dir, control, id, record,
        args.includes('--fork-session') || args.includes('--fork') ? 'prewrite' : 'foreground'], options);
    }
    children.push(child);
    return cleanup.track(child, 'fixture fakeSpawn');
  }
  function create(agents) {
    manager = new AgentManager(agents.map(normalizeAgent), { dataDir: dir, store, spawn: fakeSpawn, logbook,
      readSessionTail: readSessionTailWithRepoPi,
      acpQuotas: { kiro: { get: async () => null } } });
    const config = { workspaces: [] };
    const roster = createRosterStore({ manager, config, roster: agents, agentsFile,
      identity: { replace() {} }, workspace: { refresh() {} } });
    roster.writeRoster(roster.roster);
    const replacement = createMouseReplacement({ manager, config, rosterStore: roster, mouseConfigError });
    service = createBrainSwitch({ manager, prepare: replacement.prepare, validate: replacement.validate,
      commit: replacement.commit, afterReplace() {} }, serviceDeps);
    manager.setBrainSwitch(service);
    manager.on('session', event => events.push(event));
    manager.on('flow', event => flows.push(event));
    manager.on('log', event => logbook.recordAgentLog(event));
    manager.on('turn:begin', event => turns.push(event));
    manager.on('wash', event => washes.push(event));
  }
  create([row]);
  async function park() {
    const closed = children.filter(child => child.exitCode === null && child.signalCode === null)
      .map(child => once(child, 'close'));
    await manager.destroyAll(); await Promise.all(closed);
  }
  t.after(async () => {
    await cleanup.wait(async () => {
      for (const owner of owners) await stopOwner(owner);
      await park();
    });
    logbook.close();
    removeTempRoot(dir);
  });
  const r = { dir, work, home, control, wire, command, marker, pi, acp, children, owners, events, flows, turns, washes, park, cleanup,
    get manager() { return manager; }, get service() { return service; }, get rt() { return manager.runtime('switcher'); },
    get cfg() { return manager.get('switcher'); },
    configure(change) { fs.writeFileSync(control, JSON.stringify({ ...JSON.parse(fs.readFileSync(control, 'utf8')), ...change })); },
    saved() { return JSON.parse(fs.readFileSync(path.join(dir, 'session_switcher.json'), 'utf8')); },
    entry() { const saved = r.saved(); return saved.sessions.find(entry => entry.localSessionId === saved.localSessionId); },
    requests() { return rows(wire).filter(row => row.direction === 'in' && row.value.method === 'session/prompt'); },
    handoffs() { return [...r.requests().map(row => row.value.params.prompt[0].text),
      ...rows(path.join(dir, 'legacy.jsonl')).map(row => row.text)].filter(text => text.includes('存到')); },
    warnings() { return logbook.query({ level: 'warn' }).entries; },
    logs() { return logbook.query().entries; },
    async warm() {
      await r.rt.send('warm-up'); await until(() => r.rt.state === 'idle');
      await r.rt._sessionLedger.flush();
    },
    async finishHeld() {
      r.rt.proc.stdin.write(JSON.stringify(r.cfg.runner === 'acp' ? { method: 'fixture/finish' } : { type: 'fixture:finish' }) + '\n');
      await r.holding;
      await r.rt._sessionLedger.flush();
    },
    async stop() { const proc = r.rt.proc; const closed = proc ? once(proc, 'close') : Promise.resolve(); r.rt.stop(); await closed; },
    async reopen() {
      await park(); create(JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents);
    },
    async wash(options = {}) { return washSession(manager, 'switcher', { timeoutMs: normalCommandTimeoutMs(4000),
      onProgress: event => washes.push(event), ...options }); },
    async switchTo(actor, options) { return service.switchManual('switcher',
      actor === 'acp' ? { runner: 'acp', acp } : actor === 'pi' ? { runner: 'pi', pi } : { runner: 'claude' }, options); },
    enableAuto(limit) { manager.updateConfig('switcher', { ...r.cfg, autoWash: { enabled: true, by: 'tokens', limit } }, false); },
  };
  return r;
}

async function pending(t) {
  const r = fixture(t, { runner: 'pi' }); await r.warm();
  assert.equal((await r.switchTo('acp')).carried, 'handoff');
  assert.equal(r.entry().sessionMessages, 0);
  assert.equal(r.rt.currentSessionHasContent(), true);
  assert.ok(fs.readFileSync(r.rt.currentOpeningHandoffFile(), 'utf8').includes(r.marker));
  return r;
}
async function ready(r) {
  r.rt.start();
  await until(() => r.rt.state === 'idle' && !!r.rt.sessionId, () => r.rt.status());
}
async function state(t, column, runner = 'acp') {
  const r = column === '带着没递出去的开场交接' ? await pending(t) : fixture(t, { runner });
  if (column === '带着没递出去的开场交接') {
    r.configure({ marker: crypto.randomUUID() });
    assert.equal(fs.readFileSync(r.control, 'utf8').includes(r.marker), false);
  }
  if (!['老会话没内容', '带着没递出去的开场交接', 'Kiro没登录停着'].includes(column)) await r.warm();
  if (column === '睡着') await r.stop();
  if (column === '停窗里') {
    const closed = once(r.rt.proc, 'close');
    r.rt.holdForHumanReview({ reason: 'cybersecurity' }); await closed;
    assert.equal(r.rt.state, 'stopped');
  }
  if (column === 'Kiro没登录停着') {
    r.configure({ blocked: true }); r.rt.start(); await until(() => r.rt.startupBlocked());
  }
  if (column === '一轮在跑') {
    r.holding = r.rt.send('hold');
    await until(() => r.cfg.runner === 'acp' ? r.requests().some(row => row.value.params.prompt[0].text === 'hold')
      : rows(path.join(r.dir, 'legacy.jsonl')).some(row => row.text === 'hold'));
  }
  return r;
}

const columns = ['空闲、有内容', '一轮在跑', '睡着', '停窗里', 'Kiro没登录停着', '老会话没内容', '带着没递出去的开场交接'];
async function openingState(t, column) {
  const r = await pending(t);
  if (['A', 'B'].includes(column)) {
    r.configure({ marker: crypto.randomUUID() });
    assert.equal(fs.readFileSync(r.control, 'utf8').includes(r.marker), false);
  }
  if (column === 'B') await ready(r);
  if (column === 'C') {
    const delta = once(r.rt, 'delta');
    r.holding = r.rt.send('hold'); r.holding.catch(() => {}); await delta;
  }
  if (column === 'D') {
    await r.rt.send('first-completed');
    await r.rt._sessionLedger.flush();
  }
  assert.equal(r.entry().sessionMessages, column === 'D' ? 1 : 0);
  return r;
}

async function background(t, r, column, { hangingCatalog = false } = {}) {
  await r.park();
  const file = path.join(r.dir, 'background.cjs');
  const shutdownToken = crypto.randomUUID();
  fs.writeFileSync(file, `
    const fs = require('node:fs');
    const http = require('node:http');
    const { once } = require('node:events');
    const { setTimeout: delay } = require('node:timers/promises');
    const express = require(${JSON.stringify(require.resolve('express'))});
    const { installShutdownRoute } = require(${JSON.stringify(require.resolve('../src/lib/shutdown-request'))});
    const { normalizeAgent } = require(${JSON.stringify(require.resolve('../src/config'))});
    const { AgentManager } = require(${JSON.stringify(require.resolve('../src/lib/agent-manager'))});
    const row = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(r.dir, 'agents.json'))}, 'utf8')).agents[0];
    const manager = new AgentManager([normalizeAgent(row)], { dataDir: ${JSON.stringify(r.dir)},
      acpQuotas: { kiro: { get: async () => null } } });
    const rt = manager.runtime('switcher');
    const stop = () => { manager.destroyAll(); setTimeout(() => process.exit(0), 50); };
    process.once('SIGTERM', stop);
    const shutdownApp = express();
    installShutdownRoute(shutdownApp, { config: {}, shutdown: stop,
      readToken: () => process.env.ACP_FIXTURE_SHUTDOWN_TOKEN });
    const shutdownServer = http.createServer(shutdownApp);
    (async () => {
      if (${JSON.stringify(column)} !== 'A') {
        rt.start();
        while (rt.state !== 'idle' || !rt.sessionId) await delay(10);
        if (!${hangingCatalog}) await rt.runner.context.reading;
      }
      if (${JSON.stringify(column)} === 'C') {
        const delta = once(rt, 'delta'); rt.send('hold').catch(() => {}); await delta;
      }
      if (${JSON.stringify(column)} === 'D') {
        await rt.send('first-child-completed');
        await rt._sessionLedger.flush();
      }
      await new Promise(resolve => shutdownServer.listen(0, '127.0.0.1', resolve));
      process.send({ ready: true, sessionMessages: rt.sessionMessages, agentPid: rt.proc?.pid,
        shutdownPort: shutdownServer.address().port });
    })().catch(error => { process.send({ error: error.message }); process.exitCode = 1; });
  `);
  const child = spawn(process.execPath, ['--require', path.join(__dirname, 'clean-caller-env.js'), file], {
    cwd: r.work, env: { ...process.env, ACP_FIXTURE_SHUTDOWN_TOKEN: shutdownToken },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  r.owners.push(child);
  r.cleanup.track(child, 'fixture independent owner');
  let readyMessage = null, output = '';
  child.on('message', message => { readyMessage = message; });
  child.stdout.on('data', chunk => { output = (output + chunk).slice(-2000); });
  child.stderr.on('data', chunk => { output = (output + chunk).slice(-2000); });
  await until(() => readyMessage, () => ({ output, code: child.exitCode }));
  assert.equal(readyMessage.error, undefined);
  assert.equal(readyMessage.sessionMessages, column === 'D' ? 1 : 0);
  child.agentPid = readyMessage.agentPid;
  child.shutdownUrl = `http://127.0.0.1:${readyMessage.shutdownPort}`;
  child.shutdownToken = shutdownToken;
  return child;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

module.exports = { alive, allow, assertWindowsCommandExited, background, columns, currentSessionFile, delay, errno, fixture, fs, normalCommandTimeoutMs, once, openingState, path, pending, readLatestHandoff, ready, restrict, rows, state, stopOwner, until, washDirectories };
