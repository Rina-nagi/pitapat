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
const { AgentManager } = require('../src/lib/agent-manager');
const { createRosterStore } = require('../src/lib/roster-store');
const { createMouseReplacement } = require('../src/lib/mouse-replacement');
const { mouseConfigError } = require('../src/lib/window-entry');
const { createBrainSwitch } = require('../src/lib/brain-switch');
const { currentSessionFile } = require('../src/lib/session-handoff');
const { LogBook } = require('../src/lib/logbook');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const { readSessionTailWithRepoPi } = require('./fixtures/pi-fixture');

const fakeCli = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const [runner, mode, root, marker, sessionId, record, phase, identity] = process.argv.slice(2);
fs.appendFileSync(path.join(root, 'pids.jsonl'), JSON.stringify({ pid: process.pid, runner }) + '\n');
fs.appendFileSync(path.join(root, 'recall.jsonl'), JSON.stringify({ runner, records: process.env.MOUSECREW_RECALL_RECORDS || null }) + '\n');
const say = value => process.stdout.write(JSON.stringify(value) + '\n');
if (runner === 'claude') say({ type: 'system', subtype: 'init', session_id: sessionId });
readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (runner === 'pi' && message.type === 'get_state') {
    say({ type: 'response', command: 'get_state', success: true, data: { sessionId, sessionFile: record || null, isStreaming: false, contextUsage: { tokens: 120001, contextWindow: 200000 } } });
    return;
  }
  if (message.type === 'fixture:background') {
    say({ type: 'system', subtype: 'background_tasks_changed', tasks: message.tasks });
    return;
  }
  if (runner === 'pi' && message.type === 'get_session_stats') {
    say({ type: 'response', id: message.id, command: 'get_session_stats', success: true,
      data: { sessionFile: record || null, contextUsage: { tokens: 120001, contextWindow: 200000 } } });
    return;
  }
  const text = message.type === 'fixture:finish' ? 'BUSY'
    : message.type === 'prompt' ? message.message : message.type === 'user' ? message.message.content : null;
  if (typeof text !== 'string') return;
  if (message.type !== 'fixture:finish') fs.appendFileSync(path.join(root, 'received.jsonl'), JSON.stringify({ runner, text, phase, pid: process.pid, sessionId, record, ...JSON.parse(identity) }) + '\n');
  if (text === 'BUSY' && message.type !== 'fixture:finish') return;
  if (phase === 'prewrite' && runner === 'pi') {
    if (mode === 'timeout') return;
    if (message.type === 'prompt') say({ type: 'response', command: 'prompt', id: message.id, success: true, data: { disposition: 'started' } });
    say({ type: 'agent_start' });
    const handoff = ['## 正在做', marker, '## 不属于哪件事的话', '无', '## 手上还有', '无', '## 想到但没深入的', '无'].join('\n');
    say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: handoff }] } });
    say({ type: 'agent_settled' });
    return;
  }
  const match = text.match(/存到[： ]+([^。\n]+\.md)/);
  if (match) {
    if (mode === 'timeout') return;
    const file = match[1];
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (mode === 'invalid_file') fs.mkdirSync(file, { recursive: true });
    else if (mode !== 'no_file') {
      fs.writeFileSync(file, mode === 'empty_file' ? '' : marker + '\n\n## 手上的事·详情\n只留在详情里的内容');
      const time = mode === 'stale_file' ? new Date(0) : new Date(Date.now() + 1000);
      fs.utimesSync(file, time, time);
    }
  }
  if (record && !match && phase !== 'prewrite') fs.appendFileSync(record, JSON.stringify(runner === 'pi'
    ? { type: 'message', id: require('node:crypto').randomUUID(), parentId: 'old-message', message: { role: 'user', content: text } }
    : { type: 'user', uuid: require('node:crypto').randomUUID(), parentUuid: 'old-message',
      message: { role: 'user', content: text } }) + '\n');
  if (runner === 'claude') {
    say({ type: 'assistant', message: { content: [], usage: { input_tokens: 120001, output_tokens: 1 } } });
    say({ type: 'result', result: text, session_id: sessionId, usage: { input_tokens: 120001, output_tokens: 1 } });
  }
  else {
    say({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], usage: { input: 120001, output: 1 } } });
    say({ type: 'agent_settled' });
  }
});
`;

function rows(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
}

async function until(check, diagnostic = null) {
  for (let attempt = 0; attempt < 300; attempt++) {
    const value = check();
    if (value) return value;
    await delay(10);
  }
  assert.fail(`condition did not settle${diagnostic ? `: ${JSON.stringify(diagnostic())}` : ''}`);
}

// 会话文件是 JSONL：Windows 路径的反斜杠在原文里是转义过的，要解开再比，比的才是模型读到的字。
const textsIn = value => typeof value === 'string' ? [value]
  : value && typeof value === 'object' ? Object.values(value).flatMap(textsIn) : [];

function fixture(t, { runner = 'claude', content = true, mode = 'handoff', prewrite = false,
  checkMouse = mouseConfigError, collected = false, serviceDeps = {}, store = null, accounts = false,
  compactKind = 'work', workspace = false, resume = 'session', quotaStore = null } = {}) {
  const dir = workspace ? temporaryRoot(t).root : fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-brain-switch-'));
  const script = path.join(dir, 'fake-cli.cjs');
  fs.writeFileSync(script, fakeCli);
  const accountsRoot = path.join(dir, 'accounts');
  const accountA = path.join(accountsRoot, 'acc-a');
  const accountB = path.join(accountsRoot, 'acc-b');
  if (accounts) for (const home of [accountA, accountB]) fs.mkdirSync(home, { recursive: true });
  const marker = crypto.randomUUID();
  const transcriptMarker = `OLD-TRANSCRIPT-ONLY-${crypto.randomUUID()}`;
  const pi = { provider: 'provider-a', model: 'model-a', command: [process.execPath],
    sessionDir: path.join(dir, '.mousecrew', 'sessions', 'switcher'), extensions: [], args: [] };
  const row = { id: 'switcher', transport: 'local', runner, workDir: dir, compactKind,
    claudeHome: accounts ? accountA : path.join(dir, 'old-claude-home'), permissions: 'ask', idleTimeoutMs: 60_000,
    ...(prewrite ? { autoWash: { enabled: true, by: 'tokens', limit: 150000 } } : {}),
    ...(collected ? { side: { branch: 'parked', parentThread: 'line', collected: true,
      ...(workspace ? { parent: 'main', resume } : {}) } } : {}),
    ...(workspace ? { workspace: 'workspace', model: 'model-a', effort: 'low' } : {}),
    ...(runner === 'pi' ? { pi } : {}),
    ...(runner === 'exec' ? { exec: { command: [process.execPath, '-e', ''] } } : {}) };
  const workspaces = workspace ? [{ id: 'workspace', displayName: 'Workspace', workDir: dir,
    homeIdentity: { id: 'workspace', aliases: [] } }] : [];
  const main = workspace ? [{ ...row, id: 'main', displayName: 'Main', side: undefined }] : [];
  const cfg = normalizeAgent(row, workspaces);
  const procs = [];
  const events = [];
  const logbook = new LogBook(path.join(dir, 'logs'));
  let manager;
  const spawns = [];
  const fakeSpawn = (command, args, options) => {
    spawns.push({ args: [...args], env: { ...(options && options.env) } });
    if (args.includes('auth') && args.includes('check')) {
      return spawn(process.execPath, ['-e', 'console.log(JSON.stringify({status:"ready",provider:"provider-a",authType:"api_key"}))'], options);
    }
    if (mode === 'failed' && manager.get('switcher').runner === runner) throw new Error('fake spawn failed');
    const current = manager.runtime('switcher');
    const sessionFlag = ['--session-id', '--resume', '--session'].find(flag => args.includes(flag));
    const launchedSession = sessionFlag ? args[args.indexOf(sessionFlag) + 1] : null;
    const proc = spawn(process.execPath, [script, current.cfg.runner, mode, dir, marker,
      (workspace && launchedSession) || current.sessionId || `new-${current.cfg.runner}`,
      currentSessionFile(fs, current.cfg, current) || '',
      args.includes('--fork-session') || args.includes('--fork') ? 'prewrite' : 'foreground',
      JSON.stringify({ ...(workspace ? {
        runner: args.includes('--provider') ? 'pi' : 'claude',
        ...(launchedSession ? { sessionId: launchedSession } : {}),
      } : {}), model: args.includes('--model') ? args[args.indexOf('--model') + 1] : null,
        provider: args.includes('--provider') ? args[args.indexOf('--provider') + 1] : current.cfg.runner,
        ...(!args.includes('--provider') && options.env.CLAUDE_CONFIG_DIR
          ? { account: path.basename(options.env.CLAUDE_CONFIG_DIR) } : {}) })], options);
    procs.push(proc);
    return proc;
  };
  manager = new AgentManager([...main.map(item => normalizeAgent(item, workspaces)), cfg],
    { dataDir: dir, spawn: fakeSpawn, logbook, readSessionTail: readSessionTailWithRepoPi,
      ...(store ? { store } : {}), ...(quotaStore ? { quotaStore } : {}) });
  const config = { workspaces };
  const agentsFile = path.join(dir, 'agents.json');
  const roster = createRosterStore({ manager, config, roster: [...main, row], agentsFile,
    identity: { replace() {} }, workspace: { refresh() {} } });
  roster.writeRoster(roster.roster);
  const replacement = createMouseReplacement({ manager, config, rosterStore: roster,
    mouseConfigError: accounts ? body => mouseConfigError(body, { claudeAccountsDir: accountsRoot }) : checkMouse });
  const service = createBrainSwitch({ manager, prepare: replacement.prepare, validate: replacement.validate,
    commit: replacement.commit, afterReplace() {} }, serviceDeps);
  manager.setBrainSwitch(service);
  manager.on('brain-switch:done', event => events.push(event));
  manager.on('wash-failure:outcome', event => events.push({ washFailure: event }));
  const runtime = manager.runtime('switcher');
  let oldFile = null;
  if (content && runner !== 'exec') {
    const sessionId = `old-${runner}`;
    oldFile = runner === 'pi' ? path.join(pi.sessionDir, 'old.jsonl')
      : path.join(cfg.claudeHome, 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);
    fs.mkdirSync(path.dirname(oldFile), { recursive: true });
    fs.writeFileSync(oldFile, `${JSON.stringify(runner === 'pi'
      ? { type: 'session', version: 3, id: sessionId, cwd: dir }
      : { type: 'user', uuid: 'old-message', parentUuid: null, message: { role: 'user', content: transcriptMarker } })}\n`);
    if (runner === 'pi') fs.appendFileSync(oldFile, `${JSON.stringify({ type: 'message', id: 'old-message',
      parentId: null, message: { role: 'user', content: transcriptMarker } })}\n`);
    assert.equal(runtime.adoptSession(sessionId, null, runner), true);
    const entry = runtime.listSessions().sessions.find(item => item.sessionId === sessionId);
    assert.equal(runtime.switchSession(entry.localSessionId, 'switch').ok, true);
  }
  t.after(async () => {
    await manager.destroyAll();
    for (const proc of procs) {
      if (proc.exitCode === null && proc.signalCode === null) {
        const closed = once(proc, 'close');
        proc.kill('SIGTERM');
        await closed;
      }
    }
    logbook.close();
    if (!workspace) fs.rmSync(dir, { recursive: true, force: true });
  });
  const target = runner === 'pi' ? { runner: 'claude' } : { runner: 'pi', pi };
  function summary() {
    const current = manager.runtime('switcher');
    const file = currentSessionFile(fs, current.cfg, current);
    assert.ok(file, 'the new session has a real file');
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
      .flatMap(line => textsIn(JSON.parse(line))).join('\n');
  }
  return { dir, manager, runtime, service, events, target, oldFile, marker, transcriptMarker, roster, summary,
    accountsRoot, accountA, accountB, spawns, agentsFile,
    warnings: () => logbook.query({ level: 'warn' }).entries,
    diagnostic: () => ({ log: logbook.query().entries, status: runtime.status() }),
    received: () => rows(path.join(dir, 'received.jsonl')) };
}

const seatText = name => fs.readFileSync(path.join(__dirname, '..', 'kit', 'seat', name), 'utf8');
const isOpeningRow = row => row.text === seatText('opening-message.md')
  || row.text === seatText('opening-no-handoff.md');
const openingRows = f => f.received().filter(isOpeningRow);


module.exports = { fixture, rows, until, seatText, isOpeningRow, openingRows };
