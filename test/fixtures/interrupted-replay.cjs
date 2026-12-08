'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { temporaryRoot } = require('../server-cli-fixture.cjs');
const { createFakeProcess, piRpc } = require('./pi-fixture');
const { AgentManager } = require('../../src/lib/agent-manager');
const { normalizeAgent } = require('../../src/config');
const { LogBook } = require('../../src/lib/logbook');

const tick = () => new Promise(resolve => setImmediate(resolve));

function rig(t, overrides = {}, dependencies = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const { root } = temporaryRoot(t);
  const procs = [], events = [];
  const cfg = normalizeAgent({ id: 'one', transport: 'local', runner: 'pi', workDir: root,
    claudeHome: path.join(root, 'claude'), idleShutdown: false, turnIdleMs: 60_000, turnHardMs: 120_000,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] },
    ...overrides }, [{ id: 'seat', workDir: root, homeIdentity: { id: 'fixture-mouse', aliases: [] } }]);
  const book = new LogBook(root, { mirror: false });
  const manager = new AgentManager([cfg], { dataDir: root, logbook: book,
    spawn(command, args) {
      const proc = createFakeProcess({ input: 'json', onKill() {} });
      if (args.includes('auth') && args.includes('check')) {
        process.nextTick(() => { proc.say({ status: 'ready', provider: 'fixture', authType: 'api_key' }); proc.closeNow(); });
      } else procs.push(proc);
      return proc;
    }, ...dependencies });
  manager.on('flow', event => book.recordFlow(event));
  manager.on('log', event => book.recordAgentLog(event));
  for (const kind of ['state', 'activity', 'done']) manager.on(kind, event => events.push({ kind, ...event }));
  const rt = manager.runtime('one');
  t.after(async () => { await manager.destroyAll(); book.close(); });
  return { root, procs, manager, rt, book, events };
}

async function ready(h, index = h.procs.length - 1) {
  await tick();
  h.procs[index].say(h.rt.cfg.runner === 'claude'
    ? { type: 'system', subtype: 'init', session_id: 'replay-session' }
    : piRpc.getState({ sessionId: 'replay-session' }));
  if (h.rt.cfg.runner === 'claude') {
    const row = h.procs[index].written.findLast(value => value.type === 'user');
    if (row) h.procs[index].say({ type: 'user', isReplay: true, message: row.message });
  }
  for (const row of h.procs[index].written.filter(row => row.type === 'prompt')) {
    h.procs[index].say({ type: 'response', command: 'prompt', success: true, id: row.id,
      data: { disposition: 'started' } });
  }
  await tick();
}

async function begin(h, message = '原话\n  不要丢 🐭', opts = {}) {
  const work = h.manager.runtime('one').send(message, { source: 'dm', ...opts });
  work.catch(() => {});
  await ready(h);
  return { work, job: h.rt.currentJob, turnId: h.rt.currentJob._turn.id, prompt: prompts(h.procs[0])[0] };
}

function prompts(proc) {
  return proc.written.flatMap(row => row.type === 'prompt' ? [row.message]
    : row.type === 'user' ? [row.message.content] : []);
}

async function replace(h, index = h.procs.length - 1) {
  h.procs[index].closeNow(143, 'SIGTERM');
  await tick();
  await ready(h);
}

async function finish(h, text = '真回话', index = h.procs.length - 1) {
  if (h.rt.cfg.runner === 'claude') h.procs[index].say({ type: 'result', result: text, session_id: 'replay-session' });
  else {
    h.procs[index].say(piRpc.messageEnd(text));
    h.procs[index].say(piRpc.agentSettled());
  }
  await tick();
}

module.exports = { assert, rig, tick, ready, begin, prompts, replace, finish, piRpc };
