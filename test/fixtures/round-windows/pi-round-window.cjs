'use strict';

const { boot, flushEventLoop, fs, normalizeAgent, os, path } = require('../../routes-helpers.cjs');
const { createFakeProcess, piSignal } = require('../pi-fixture');
const { SessionManager } = require('../../../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js');

function assistant(text) {
  return { role: 'assistant', content: [{ type: 'text', text }], api: 'openai-responses', provider: 'fixture', model: 'fixture',
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: Date.now() };
}

module.exports = async function piRoundWindow(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'all-rounds-'));
  const sessionDir = path.join(root, 'sessions');
  let native = SessionManager.create(root, sessionDir);
  native.appendMessage({ role: 'user', content: 'preserved seed', timestamp: Date.now() });
  native.appendMessage(assistant('preserved seed answer'));
  const file = native.getSessionFile();
  const raw = [{ id: 'local', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'fixture', model: 'fixture', sessionDir, extensions: [], args: [] } }];
  const h = await boot(t, raw.map(normalizeAgent), {}, raw);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  h.ctx.conversationArchive.ready = true;
  const requests = [];
  h.ctx.manager.deps.spawn = () => {
    native = SessionManager.open(file, sessionDir);
    const proc = createFakeProcess({ input: 'json' });
    proc.on('stdin-message', request => {
      if (request.type === 'get_state') queueMicrotask(() => proc.say({ type: 'response', command: 'get_state', success: true,
        data: { sessionId: native.getSessionId(), sessionFile: file, isStreaming: false } }));
      if (request.type === 'prompt') {
        native.appendMessage({ role: 'user', content: request.message, timestamp: Date.now() });
        requests.push(native.buildSessionContext().messages);
      }
    });
    return proc;
  };
  const runtime = h.ctx.manager.runtime('local');
  const finish = async text => {
    native.appendMessage(assistant(text));
    runtime._handleSignal(piSignal.done(text));
    await flushEventLoop();
  };
  await h.call('POST', '/api/agent/local/chat', { message: 'bootstrap' });
  await flushEventLoop();
  await finish('bootstrap answer');
  return { ...h, root, runtime, file, requests, finish, native: () => native,
    rows: () => h.ctx.store.msg.all.all('dm-local'),
    rounds: async () => {
      const paged = [];
      for (let from = 1; from !== null;) {
        const page = (await h.call('GET', `/api/agent/local/rounds?from=${from}`)).body;
        paged.push(...page.rounds);
        from = page.next ?? null;
      }
      const rounds = [];
      for (const { messageId } of paged) {
        const checked = await h.call('GET', `/api/agent/local/rounds?messageId=${messageId}`);
        if (checked.status === 200) rounds.push(checked.body.round);
      }
      return rounds;
    } };
};
