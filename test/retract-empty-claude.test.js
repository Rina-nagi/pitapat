'use strict';

const { assert, boot, fs, normalizeAgent, os, path, test } = require('./routes-helpers.cjs');
const { randomUUID } = require('node:crypto');
const { SessionLedger } = require('../src/lib/session-ledger');

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-empty-claude-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [{ id: 'local', transport: 'local', runner: 'claude', workDir: root, claudeHome: path.join(root, 'home') }];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw);
  ctx.conversationArchive.ready = true;
  const runtime = ctx.manager.runtime('local');
  runtime.send = async (_message, options) => {
    const localId = runtime.ensureLocalSession();
    options.onStart(localId, randomUUID(), new Date().toISOString());
    return { text: '', localSessionId: localId };
  };
  assert.equal((await call('POST', '/api/agent/local/chat', { message: 'first message' })).status, 200);
  const id = randomUUID();
  runtime._handleSignal({ type: 'session', sessionId: id });
  const localId = runtime.localSessionId;
  const file = runtime.currentSessionFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const original = `${JSON.stringify({ type: 'assistant', uuid: randomUUID(), message: { content: [] } })}\n`;
  fs.writeFileSync(file, original);
  const directory = file.slice(0, -'.jsonl'.length);
  fs.mkdirSync(path.join(directory, 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'subagents', 'unrecognized.txt'), 'private trace');
  const message = ctx.store.msg.all.all('dm-local').find(row => row.content === 'first message');
  return { call, ctx, runtime, id, localId, file, directory, original, message };
}

test('emptying a Claude session removes its files and reserves its id across restart', async t => {
  const { call, runtime, id, localId, file, directory, message } = await fixture(t);
  const result = await call('POST', '/api/agent/local/rounds/retract', { messageId: message.id });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(directory), false);
  assert.equal(runtime.localSessionId, localId);
  assert.equal(runtime.sessionId, null);
  const args = runtime.buildSpawnArgs().args;
  assert.equal(args[args.indexOf('--session-id') + 1], id);
  assert.equal(args.includes('--resume'), false);
  const ledgerFile = runtime._sessionLedger.file.filePath;
  const ledger = new SessionLedger({ dataDir: path.dirname(ledgerFile), name: 'local', runner: 'claude' });
  ledger.load();
  assert.equal(ledger.localSessionId, localId);
  assert.equal(ledger.sessionId, null);
  assert.equal(ledger.ensureNextClaudeSessionId(), id);
  runtime._handleSignal({ type: 'session', sessionId: id });
  const resumed = runtime.buildSpawnArgs().args;
  assert.equal(resumed[resumed.indexOf('--resume') + 1], id);
  assert.equal(resumed.includes('--session-id'), false);
});

test('failed removal of the Claude session directory restores the file, directory and rows', async t => {
  const { call, ctx, runtime, id, file, directory, original, message } = await fixture(t);
  const rows = ctx.store.msg.all.all('dm-local');
  const remove = fs.rmSync;
  fs.rmSync = (target, options) => {
    if (target === directory) {
      remove(path.join(directory, 'subagents', 'unrecognized.txt'));
      throw Object.assign(new Error('simulated directory failure'), { code: 'EIO' });
    }
    return remove(target, options);
  };
  let result;
  try { result = await call('POST', '/api/agent/local/rounds/retract', { messageId: message.id }); }
  finally { fs.rmSync = remove; }
  assert.equal(result.status, 500);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(fs.readFileSync(path.join(directory, 'subagents', 'unrecognized.txt'), 'utf8'), 'private trace');
  assert.equal(runtime.sessionId, id);
  assert.deepEqual(ctx.store.msg.all.all('dm-local'), rows);
});

test('failed reservation of the original Claude id restores files and ledger', async t => {
  const { call, ctx, runtime, id, file, directory, original, message } = await fixture(t);
  const rows = ctx.store.msg.all.all('dm-local');
  const save = runtime._saveSession;
  runtime._saveSession = function() { return this.sessionId === null ? false : save.call(this); };
  let result;
  try { result = await call('POST', '/api/agent/local/rounds/retract', { messageId: message.id }); }
  finally { runtime._saveSession = save; }
  assert.equal(result.status, 500);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(fs.readFileSync(path.join(directory, 'subagents', 'unrecognized.txt'), 'utf8'), 'private trace');
  assert.equal(runtime.sessionId, id);
  assert.deepEqual(ctx.store.msg.all.all('dm-local'), rows);
  const ledgerFile = runtime._sessionLedger.file.filePath;
  const ledger = new SessionLedger({ dataDir: path.dirname(ledgerFile), name: 'local', runner: 'claude' });
  ledger.load();
  assert.equal(ledger.sessionId, id);
});
