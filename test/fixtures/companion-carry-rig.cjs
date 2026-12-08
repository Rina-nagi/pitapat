'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { boot } = require('../routes-helpers.cjs');
const { normalizeAgent } = require('../../src/config');
const { AgentManager } = require('../../src/lib/agent-manager');
const { createFakeProcess, piRpc } = require('./pi-fixture');
const washDirectories = require('../../kit/core/wash-dirs/washDirectories');
const toPiSession = require('../../kit/import/toPiSession');
const toClaudeCodeSession = require('../../kit/import/toClaudeCodeSession');
const claudeProjectDirectory = require('../../kit/import/claudeProjectDirectory');
const estimateMessageTokens = require('../../kit/import/estimateMessageTokens');
const findPiSessionFile = require('../../src/lib/pi-session-file');
const { SessionManager } = require(path.resolve(__dirname, '../../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js'));

async function until(check, label) {
  const deadline = Date.now() + 4000;
  while (!check()) { assert.ok(Date.now() < deadline, label); await delay(5); }
}

async function rig(t, { runner = 'pi', sourceRunner = 'pi', size = 40000, autoWash, relay, roster, deps = {}, dataDir } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-carry-'));
  fs.mkdirSync(path.join(root, 'desk'));
  const workspaces = roster ? roster.workspaces.map(row => ({ ...row, workDir: row.workDir || path.join(root, row.id) }))
    : [{ id: 'companion', displayName: 'Companion', workDir: root, companion: true,
    homeIdentity: { id: 'companion', aliases: ['Companion'] },
    ...(relay ? { conversationRelay: relay } : {}) }, { id: 'desk', displayName: 'Desk', workDir: path.join(root, 'desk') }];
  if (roster) for (const workspace of workspaces) fs.mkdirSync(workspace.workDir, { recursive: true });
  const raw = (roster?.agents || ['a', 'b', 'c', 'side', 'desk'].map(id => ({ id }))).map(({ id, ...row }) => ({ id, displayName: id.toUpperCase(),
    workspace: id === 'desk' ? 'desk' : 'companion', transport: 'local',
    runner: id === 'b' ? runner : id === 'a' ? sourceRunner : 'pi',
    cliCommand: `fixture-${id}`, permissions: 'never', localMcp: false, kimiCu: false,
    autoCompact: false, idleShutdown: false, lifetick: false, contextLimit: typeof size === 'number' && size > 0 ? size : 40000,
    claudeHome: path.join(root, 'claude-home'),
    ...(id === 'b' && autoWash ? { autoWash } : {}),
    pi: { command: [`fixture-${id}`], provider: 'fixture', model: 'fixture', extensions: [], args: [] },
    ...(id === 'b' && runner === 'exec' || id === 'a' && sourceRunner === 'exec'
      ? { exec: { command: `fixture-${id}` } } : {}),
    ...(id === 'side' ? { side: { parent: 'a', branch: 'topic', parentThread: 'topic', collected: false } } : {}), ...row }));
  const prompts = [], flows = [], relays = [], processes = new Map();
  let manager;
  const spawn = (command, args) => {
    const id = command.startsWith('fixture-') ? command.slice(8) : 'b';
    const cfg = manager.get(id);
    const proc = createFakeProcess({ input: cfg.runner === 'exec' ? 'raw' : 'json' });
    if (args.includes('auth') && args.includes('check')) {
      queueMicrotask(() => { proc.say({ status: 'ready', authType: 'api_key' }); proc.closeNow(0); });
      return proc;
    }
    processes.set(id, proc);
    let sessionId = args[args.indexOf('--session') + 1];
    if (!args.includes('--session')) sessionId = null;
    let sessionFile;
    if (cfg.runner === 'pi') {
      if (sessionId) sessionFile = findPiSessionFile(fs, cfg.pi.sessionDir, sessionId);
      else ({ sessionId, path: sessionFile } = toPiSession([], { sessionDir: cfg.pi.sessionDir,
        cwd: cfg.workDir, provider: cfg.pi.provider, model: cfg.pi.model }));
      assert.ok(sessionFile, 'Pi is actually resumed from a file written by the shared writer');
    } else if (cfg.runner === 'claude') {
      const option = args.includes('--resume') ? '--resume' : '--session-id';
      sessionId = args[args.indexOf(option) + 1];
      queueMicrotask(() => proc.say({ type: 'system', subtype: 'init', session_id: sessionId }));
    }
    proc.on('stdin-message', request => {
      if (request.type === 'get_state') queueMicrotask(() => proc.say(piRpc.getState({ sessionId, sessionFile })));
      if (request.type === 'get_commands') queueMicrotask(() => proc.say({ type: 'response', command: 'get_commands',
        id: request.id, success: true, data: { commands: [{ name: 'usage', source: 'extension' }] } }));
      if (request.type === 'prompt' || request.type === 'user') {
        prompts.push({ id, text: request.type === 'prompt' ? request.message : request.message.content, sessionId });
        if (request.type === 'prompt') queueMicrotask(() => proc.say({ type: 'response', command: 'prompt', id: request.id, success: true }));
      }
    });
    if (cfg.runner === 'exec') proc.stdin.on('data', chunk => prompts.push({ id, text: chunk.toString(), sessionId: null }));
    return proc;
  };
  const originalRuntime = AgentManager.prototype.runtime;
  t.mock.method(AgentManager.prototype, 'runtime', function (id) {
    this.deps.spawn = spawn;
    return originalRuntime.call(this, id);
  });
  const h = await boot(t, raw.map(row => normalizeAgent(row, workspaces)), dataDir ? { dbPath: path.join(dataDir, 'test.db') } : {},
    { workspaces, agents: raw },
    { ...deps, pi: { modelContextWindow: async () => { if (size instanceof Error) throw size; return typeof size === 'function' ? size() : size; } } });
  manager = h.ctx.manager;
  h.ctx.conversationArchive.ready = true;
  manager.on('flow', event => flows.push(event));
  manager.on('wash', event => { if (event.type === 'companion-relay') relays.push(event); });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const chat = (id, message) => h.call('POST', `/api/agent/${id}/chat`, { message });
  const reply = async (id, text = `${id}-answer`) => {
    const rt = manager.runtime(id), job = rt.currentJob, proc = processes.get(id);
    if (rt.cfg.runner === 'pi') { proc.say(piRpc.messageEnd(text)); proc.say(piRpc.agentSettled()); }
    else if (rt.cfg.runner === 'claude') proc.say({ type: 'result', subtype: 'success', result: text, session_id: rt.sessionId });
    else { proc.stdout.write(text); proc.closeNow(0); }
    await until(() => rt.currentJob !== job, `${id} settled`);
  };
  const complete = async (id, text) => {
    assert.equal((await chat(id, text)).status, 200);
    await until(() => prompts.some(item => item.id === id && item.text === text), `${id} receives ${text.slice(0, 40)}`);
    await reply(id);
  };
  const record = (id, role, content, at = new Date().toISOString(), metadata = {}) => {
    const result = h.ctx.store.msg.insert.run(`dm-${id}`, role, content, at,
      JSON.stringify({ source: 'app', caller: 'dm', ...metadata }));
    const row = { id: Number(result.lastInsertRowid), role, content, ts: at, metadata: JSON.stringify({ caller: 'dm', ...metadata }) };
    h.ctx.conversationArchive.record(row, manager.get(id));
    return row.id;
  };
  const handoff = (id, name, text, time) => {
    const dir = washDirectories(manager.get(id).workDir, id).handoff;
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    fs.writeFileSync(file, text);
    fs.utimesSync(file, new Date(time), new Date(time));
    return file;
  };
  const context = (id = 'b') => {
    const cfg = manager.get(id), rt = manager.runtime(id);
    return SessionManager.open(findPiSessionFile(fs, cfg.pi.sessionDir, rt.sessionId), path.join(root, `read-${id}`))
      .buildSessionContext().messages;
  };
  return { ...h, root, manager, prompts, flows, relays, processes, chat, reply, complete, record, handoff, context };
}

const texts = messages => messages.map(message => message.role === 'compactionSummary' ? message.summary
  : typeof message.content === 'string' ? message.content : message.content.map(block => block.text).join(''));
const notice = h => h.flows.filter(event => event.kind === 'log' && event.text.startsWith('已携带此前的')).at(-1)?.text;
const relayEnd = h => h.relays.filter(event => event.phase === 'end').at(-1);

function seedTarget(h, id, text, summary) {
  const cfg = h.manager.get(id), rt = h.manager.runtime(id);
  const messages = typeof text === 'string'
    ? [{ role: 'user', text, timestamp: new Date().toISOString(), estimatedTokens: estimateMessageTokens(text) }] : text;
  const options = summary === undefined ? {} : { summary, keepFromIndex: 0 };
  const result = cfg.runner === 'pi' ? toPiSession(messages, { sessionDir: cfg.pi.sessionDir, cwd: cfg.workDir,
    provider: cfg.pi.provider, model: cfg.pi.model, ...options })
    : toClaudeCodeSession(messages, { cwd: cfg.workDir, claudeHome: cfg.claudeHome, ...options });
  assert.equal(rt.adoptImportedSession(result.sessionId, null, cfg.runner).ok, true);
  return { ...result, localSessionId: rt.localSessionId, bytes: fs.readFileSync(result.path) };
}

function recordedSource(h, id) {
  const cfg = h.manager.get(id), rt = h.manager.runtime(id);
  const fixture = path.join(__dirname, 'session-tail', 'recorded',
    cfg.runner === 'pi' ? 'pi-direct.jsonl' : 'claude-s7ab-two-tools.jsonl');
  const rows = fs.readFileSync(fixture, 'utf8').trim().split('\n').map(JSON.parse);
  const sessionId = cfg.runner === 'pi' ? rows.find(row => row.type === 'session').id : randomUUID();
  const file = cfg.runner === 'pi' ? path.join(cfg.pi.sessionDir, `${sessionId}.jsonl`)
    : path.join(cfg.claudeHome, 'projects', claudeProjectDirectory(cfg.workDir), `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.copyFileSync(fixture, file);
  assert.equal(rt.adoptImportedSession(sessionId, null, cfg.runner).ok, true);
  return { path: file, bytes: fs.readFileSync(file) };
}

module.exports = { until, rig, texts, notice, relayEnd, seedTarget, recordedSource };
