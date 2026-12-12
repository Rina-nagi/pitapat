// chat-tail.js — the last stretch of one window's own chat, carried by the opening handoff of
// a brain that keeps no session file (acp). Real sqlite; a fake ACP agent in a real process
// for the end-to-end wash.

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { normalizeAgent } = require('../src/config');
const { open } = require('../src/db');
const { AgentManager } = require('../src/lib/agent-manager');
const { LogBook } = require('../src/lib/logbook');
const washSession = require('../src/lib/session-wash');
const readChatTail = require('../src/lib/chat-tail');
const { normalCommandTimeoutMs } = require('./windows-fake-command');
const createFixtureCommand = require('./fixture-command.cjs');

function makeStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-tail-'));
  const store = open(path.join(dir, 'db.sqlite'));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return store;
}

let clock = 0;
function put(store, channel, role, content, metadata = {}, session = 's-1') {
  clock += 1;
  const ts = new Date(Date.UTC(2026, 10, 12, 9, 0, 0, clock)).toISOString();
  return store.msg.insert.run(channel, role, content, ts,
    JSON.stringify({ ...metadata, localSessionId: session }));
}

test('readChatTail: newest-first stretch of one session, oldest-first in the text, speakers named', (t) => {
  const store = makeStore(t);
  put(store, 'dm-k1', 'user', '早上的话');
  put(store, 'dm-k1', 'assistant', '早上的回话');
  put(store, 'dm-k1', 'system', '— 会话分隔 —', { type: 'session-separator' });
  put(store, 'dm-k1', 'user', '/clear', { type: 'command' });
  put(store, 'dm-k1', 'assistant', '请你写交接', { caller: 'wash' });
  put(store, 'dm-k1', 'user', '第二句');
  put(store, 'dm-k1', 'assistant', '第二句的回话', { sender: 'k1' });
  put(store, 'dm-k1', 'system', '收到一条群消息：x', { type: 'delivery' });
  put(store, 'dm-other', 'user', '别的窗口的话');
  put(store, 'dm-k1', 'user', '更早那条会话里的话', {}, 's-0');

  const tail = readChatTail({ store, agent: 'k1', localSessionId: 's-1' });
  assert.equal(tail.text, [
    readChatTail.HEADER, '',
    '她：早上的话',
    '这只窗口：早上的回话',
    '她：第二句',
    '这只窗口：第二句的回话',
  ].join('\n'));
  assert.ok(!tail.text.includes('/clear'), 'a slash command is not something she said');
  assert.ok(!tail.text.includes('请你写交接'), 'the handoff turn and its reply are not the chat');
  assert.ok(!tail.text.includes('收到一条群消息'), 'system rows are not the chat');
  assert.ok(!tail.text.includes('更早那条会话'), 'only the session being washed');
  assert.ok(!tail.text.includes('别的窗口'), 'only this window');
});

test('readChatTail: takes from the newest backwards and stops when the stretch is full', (t) => {
  const store = makeStore(t);
  const long = 'x'.repeat(4 * 1000);
  put(store, 'dm-k1', 'user', `OLDEST${'y'.repeat(4 * 1000)}`);
  put(store, 'dm-k1', 'user', long);
  put(store, 'dm-k1', 'assistant', 'NEWEST');
  const tail = readChatTail({ store, agent: 'k1', localSessionId: 's-1', limitTokens: 1200 });
  assert.ok(tail.text.includes('NEWEST'));
  assert.ok(!tail.text.includes('OLDEST'), 'the stretch stops once it is full');
  assert.ok(tail.estimatedTokens <= 1200);
});

test('readChatTail: one message longer than the whole stretch keeps its tail only', (t) => {
  const store = makeStore(t);
  const body = `${'前面的话'.repeat(20000)}口令-在尾巴上`;
  put(store, 'dm-k1', 'assistant', 'before');
  put(store, 'dm-k1', 'user', body);
  const tail = readChatTail({ store, agent: 'k1', localSessionId: 's-1', limitTokens: 50 });
  assert.ok(tail.text.includes('口令-在尾巴上'), 'the end of a very long message survives');
  assert.ok(tail.text.length < 400, 'and only its end');
  assert.ok(!tail.text.includes('before'), 'nothing older follows it');
});

test('readChatTail: a long message behind newer short ones keeps its tail, not dropped', (t) => {
  const store = makeStore(t);
  const body = `${'前面的话'.repeat(47500)}口令-最末尾`;
  assert.ok(body.length > 4 * 20000, 'longer than the whole stretch on its own');
  put(store, 'dm-k1', 'user', '更早的一句');
  put(store, 'dm-k1', 'user', body);
  put(store, 'dm-k1', 'user', '长话之后的第一句');
  put(store, 'dm-k1', 'assistant', '长话之后的第二句');
  const tail = readChatTail({ store, agent: 'k1', localSessionId: 's-1' });
  assert.ok(tail.text.includes('口令-最末尾'), 'the end of the long message survives');
  assert.ok(tail.text.includes('长话之后的第二句'), 'and so do the newer short ones');
  assert.ok(tail.text.includes('长话之后的第一句'));
  assert.ok(!tail.text.includes('更早的一句'), 'nothing older than the long message gets in');
  assert.ok(tail.text.length < 4 * 20000 * 2, 'the total stays inside the budget');
});

test('readChatTail with afterMs: only what was said from then on, and overflow says the budget ran out first', (t) => {
  const store = makeStore(t);
  put(store, 'dm-k1', 'user', '复制之前那句');
  const cut = Date.UTC(2026, 10, 12, 9, 0, 0, clock + 1);
  put(store, 'dm-k1', 'user', '复制之后第一句');
  put(store, 'dm-k1', 'assistant', '复制之后的回话');
  const after = readChatTail({ store, agent: 'k1', localSessionId: 's-1', afterMs: cut });
  assert.ok(after.text.includes('复制之后第一句') && after.text.includes('复制之后的回话'));
  assert.ok(!after.text.includes('复制之前那句'), 'nothing from before the cut');
  assert.equal(after.overflow, false, 'reached the cut inside the budget');
  const short = readChatTail({ store, agent: 'k1', localSessionId: 's-1', afterMs: cut, limitTokens: 3 });
  assert.equal(short.overflow, true, 'the budget ran out before the cut');
  const empty = readChatTail({ store, agent: 'k1', localSessionId: 's-1', afterMs: Date.UTC(2030, 0, 1) });
  assert.deepEqual([empty.text, empty.overflow], ['', false], 'nothing said since: empty, not overflow');
  assert.equal(readChatTail({ store, agent: 'k1', localSessionId: 's-1', limitTokens: 3 }).overflow, false,
    'without a cut a full budget is the normal stretch');
});

test('readChatTail with afterMs: filling the budget exactly is not overflow; one more message from then on is', (t) => {
  const store = makeStore(t);
  const cut = Date.UTC(2026, 10, 12, 9, 0, 0, clock + 1);
  put(store, 'dm-k1', 'user', 'aaaa');
  put(store, 'dm-k1', 'assistant', 'bbbb');
  const exact = readChatTail({ store, agent: 'k1', localSessionId: 's-1', afterMs: cut, limitTokens: 2 });
  assert.equal(exact.estimatedTokens, 2);
  assert.equal(exact.overflow, false, 'everything said since the cut fits exactly, nothing more to read');
  const fenced = makeStore(t);
  put(fenced, 'dm-k1', 'user', '复制之前那句');
  const fencedCut = Date.UTC(2026, 10, 12, 9, 0, 0, clock + 1);
  put(fenced, 'dm-k1', 'user', 'aaaa');
  put(fenced, 'dm-k1', 'assistant', 'bbbb');
  assert.equal(readChatTail({ store: fenced, agent: 'k1', localSessionId: 's-1', afterMs: fencedCut, limitTokens: 2 }).overflow,
    false, 'full exactly, and the next one is from before the cut');
  put(store, 'dm-k1', 'user', 'cccc');
  const over = readChatTail({ store, agent: 'k1', localSessionId: 's-1', afterMs: cut, limitTokens: 2 });
  assert.equal(over.overflow, true, 'a third message from after the cut does not fit');
  assert.ok(over.text.includes('cccc') && over.text.includes('bbbb') && !over.text.includes('aaaa'));
});

test('readChatTail with afterMs: tool calls and their results after the cut count toward the budget; only the talk is carried', (t) => {
  const tool = { type: 'tool', id: 'tool-1', name: 'shell', input: { command: 'cat big.log' }, output: '出'.repeat(400) };
  const store = makeStore(t);
  put(store, 'dm-k1', 'user', '复制之前那句');
  const cut = Date.UTC(2026, 10, 12, 9, 0, 0, clock + 1);
  put(store, 'dm-k1', 'user', '去看一眼');
  put(store, 'dm-k1', 'assistant', '看完了', { turn: { items: [tool] } });
  const busy = readChatTail({ store, agent: 'k1', localSessionId: 's-1', afterMs: cut, limitTokens: 50 });
  assert.equal(busy.overflow, true, 'a short reply with a long tool result is more than the budget');
  const quiet = makeStore(t);
  put(quiet, 'dm-k1', 'user', '复制之前那句');
  const quietCut = Date.UTC(2026, 10, 12, 9, 0, 0, clock + 1);
  put(quiet, 'dm-k1', 'user', '去看一眼');
  put(quiet, 'dm-k1', 'assistant', '看完了');
  const talk = readChatTail({ store: quiet, agent: 'k1', localSessionId: 's-1', afterMs: quietCut, limitTokens: 50 });
  assert.equal(talk.overflow, false, 'the same talk without the tool work fits');
  const roomy = readChatTail({ store, agent: 'k1', localSessionId: 's-1', afterMs: cut });
  assert.equal(roomy.overflow, false);
  assert.ok(roomy.text.includes('看完了') && roomy.text.includes('去看一眼'));
  assert.ok(!roomy.text.includes('出出') && !roomy.text.includes('cat big.log'), 'the tool call is measured, never carried');
  assert.equal(readChatTail({ store, agent: 'k1', localSessionId: 's-1', limitTokens: 50 }).text.includes('看完了'), true,
    'without a cut the tool work is not counted: the normal stretch still carries the reply');
});

test('readChatTail with afterMs: thinking after the cut counts toward the budget too', (t) => {
  const store = makeStore(t);
  const cut = Date.UTC(2026, 10, 12, 9, 0, 0, clock + 1);
  put(store, 'dm-k1', 'user', '想一想');
  put(store, 'dm-k1', 'assistant', '想好了', { turn: { items: [{ type: 'thought', id: 'thought-1', text: '想'.repeat(400) }] } });
  assert.equal(readChatTail({ store, agent: 'k1', localSessionId: 's-1', afterMs: cut, limitTokens: 50 }).overflow, true);
  const roomy = readChatTail({ store, agent: 'k1', localSessionId: 's-1', afterMs: cut });
  assert.ok(roomy.text.includes('想好了') && !roomy.text.includes('想想想'), 'the thinking is measured, never carried');
});

test('readChatTail: with afterMs the stretch says it is newer than the handoff and from what minute; without, it is reference only', (t) => {
  const store = makeStore(t);
  const cut = Date.UTC(2026, 10, 12, 9, 0, 0, clock + 1);
  put(store, 'dm-k1', 'user', '复制之后那句');
  const after = readChatTail({ store, agent: 'k1', localSessionId: 's-1', afterMs: cut });
  assert.ok(after.text.startsWith(`${readChatTail.headerAfter(cut)}\n\n`), after.text);
  const local = new Date(cut);
  const minute = `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')} `
    + `${String(local.getHours()).padStart(2, '0')}:${String(local.getMinutes()).padStart(2, '0')}`;
  assert.ok(readChatTail.headerAfter(cut).includes(`照 ${minute} 那一刻`), 'the minute of the copy, in local time like the handoff header');
  assert.ok(/比交接新/.test(after.text) && /以这里为准/.test(after.text) && /没有工具调用/.test(after.text));
  assert.ok(!after.text.includes(readChatTail.HEADER));
  const plain = readChatTail({ store, agent: 'k1', localSessionId: 's-1' });
  assert.ok(plain.text.startsWith(`${readChatTail.HEADER}\n\n`), plain.text);
});

test('readChatTail: nothing to read from throws a code, never text', (t) => {
  const store = makeStore(t);
  put(store, 'dm-k1', 'user', '只有一句', {}, 's-9');
  assert.throws(() => readChatTail({ store, agent: 'k1' }), { code: 'no_session' });
  assert.throws(() => readChatTail({ store: null, agent: 'k1', localSessionId: 's-1' }), { code: 'no_store' });
  assert.throws(() => readChatTail({ store: { db: null }, agent: 'k1', localSessionId: 's-1' }), { code: 'no_store' });
  const empty = readChatTail({ store, agent: 'k1', localSessionId: 's-1' });
  assert.equal(empty.text, '', 'a session with no messages is an empty stretch, not an error');
});

function fixture(t, { withStore = true, storeThrows = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-tail-e2e-'));
  const work = path.join(dir, 'work'), home = path.join(dir, 'home');
  fs.mkdirSync(work); fs.mkdirSync(home);
  const control = path.join(dir, 'control.json'), wire = path.join(dir, 'wire.jsonl');
  // Node without a shell cannot start a script on Windows: the fake ACP agent has to be the
  // .exe launcher there, the same way acp-handoff / acp-runtime start it (test/fake-claude-exe.js).
  const fake = path.join(__dirname, 'fixtures/fake-acp-agent.js');
  const command = createFixtureCommand(dir, 'kiro-cli', fake);
  fs.writeFileSync(control, JSON.stringify({ model: 'fixture-current', window: 200000, percentage: 8.17,
    marker: '交接里没有口令' }));
  const store = withStore ? open(path.join(dir, 'db.sqlite')) : null;
  const agents = [{ id: 'k1', transport: 'local', runner: 'acp', workDir: work, permissions: 'never',
    idleTimeoutMs: 60000, turnIdleMs: 60000, turnHardMs: 120000, env: { HOME: home },
    acp: { provider: 'kiro', command, env: { HOME: home, ACP_FIXTURE_CONTROL: control, ACP_FIXTURE_LOG: wire } } }];
  const logbook = new LogBook(path.join(dir, 'logs'));
  const deps = { dataDir: dir, spawn: (binary, args, options) => spawn(binary, args, options), logbook,
    acpQuotas: { kiro: { get: async () => null } } };
  if (store && !storeThrows) deps.store = store;
  if (storeThrows) deps.store = { db: { prepare() { throw new Error('disk on fire'); } } };
  const manager = new AgentManager(agents.map(normalizeAgent), deps);
  const r = {
    dir, wire, store, manager,
    get rt() { return manager.runtime('k1'); },
    warnings() { return logbook.query({ level: 'warn' }).entries; },
    async warm() { await r.rt.send('warm-up'); await until(() => r.rt.state === 'idle'); },
    prompts() {
      return fs.existsSync(wire) ? fs.readFileSync(wire, 'utf8').trim().split('\n').filter(Boolean)
        .map(line => JSON.parse(line))
        .filter(row => row.direction === 'in' && row.value.method === 'session/prompt')
        .map(row => row.value.params.prompt[0].text) : [];
    },
  };
  t.after(async () => {
    const proc = r.rt?.proc;
    const closed = proc ? once(proc, 'close') : Promise.resolve();
    const destroyed = [];
    const destroy = () => { destroyed.push(new Date().toISOString()); return manager.destroyAll(); };
    await destroy(); await closed;
    logbook.close();
    if (store) store.close();
    // Windows holds an image file for a moment after its process exits, and a directory under
    // this fixture can still be busy after that: retry, destroying again in between, and when
    // the deadline passes say which process still names it and when destroyAll ran (C-001).
    const deadline = Date.now() + 10000;
    for (;;) {
      try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch (error) {
        if (!['EBUSY', 'EPERM'].includes(error.code)) throw error;
        if (Date.now() > deadline) throw Object.assign(new Error(
          `fixture directory still busy: ${error.message}; destroyAll at ${destroyed.join(', ')}; holding it: ${holdersUnder(dir)}`), { cause: error });
      }
      await destroy();
      await delay(100);
    }
  });
  return r;
}

// Which process still names this directory: on Windows the process table answers, and only the
// cleanup's give-up path asks — listing processes there costs seconds.
function holdersUnder(directory) {
  if (process.platform !== 'win32') return 'not asked on this platform';
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const quoted = directory.replace(/'/g, "''");
  const script = `Get-CimInstance Win32_Process | Where-Object { ($_.ExecutablePath -and $_.ExecutablePath.StartsWith('${quoted}')) -or ($_.CommandLine -and $_.CommandLine.Contains('${quoted}')) } | ForEach-Object { '{0} pid={1} ppid={2} started={3} exe={4}' -f $_.Name, $_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToString('o'), $_.ExecutablePath }`;
  try {
    return execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 20000 }).trim() || 'no process names it';
  } catch (error) {
    return `process lookup failed: ${error.message}`;
  }
}

async function until(check, ms = 20000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (check()) return;
    await delay(50);
  }
  throw new Error('timed out');
}

const PASSWORD = '口令-K4-0631';
const LONG = `${'很长的一段话，'.repeat(6000)}${PASSWORD}`;

test('a Kiro wash carries the last stretch of the old session into the new session head', async (t) => {
  const r = fixture(t);
  await r.warm();
  const session = r.rt.localSessionId;
  assert.ok(session);
  put(r.store, 'dm-k1', 'user', '上一窗之前那条会话', {}, 'older-session');
  put(r.store, 'dm-k1', 'user', LONG, {}, session);
  put(r.store, 'dm-k1', 'assistant', '长话的回话', {}, session);
  put(r.store, 'dm-k1', 'user', '后面一句短的', {}, session);
  put(r.store, 'dm-other', 'user', '别的窗口的话', {}, session);

  const result = await washSession(r.manager, 'k1', {
    timeoutMs: normalCommandTimeoutMs(8000), onProgress() {},
  });
  assert.equal(result.status, 'done');
  const head = fs.readFileSync(r.rt.currentOpeningHandoffFile(), 'utf8');
  assert.ok(head.includes(readChatTail.HEADER), 'the stretch has its own heading');
  assert.ok(head.includes(PASSWORD), 'the password at the end of the long message is in the new head');
  assert.ok(head.includes('她：后面一句短的'), 'the short lines that follow it too');
  assert.ok(head.indexOf(PASSWORD) < head.indexOf('后面一句短的'), 'in the order they were said');
  assert.ok(!head.includes('上一窗之前那条会话'), 'not the session before the old one');
  assert.ok(!head.includes('别的窗口的话'), 'not another window');
  assert.ok(head.indexOf('交接里没有口令') < head.indexOf(readChatTail.HEADER), 'after the summary');
  await r.rt.send('新窗第一句');
  const firstPrompt = r.prompts().at(-1);
  assert.ok(firstPrompt.includes(PASSWORD), 'and it really reaches the new session as its first input');
  assert.ok(firstPrompt.indexOf(PASSWORD) < firstPrompt.indexOf('新窗第一句'), 'ahead of what she says next');
  const warnings = r.warnings().map(entry => entry.text).join('\n');
  assert.ok(!warnings.includes(PASSWORD), 'warnings never carry the words themselves');
  assert.ok(!warnings.includes('chat tail'), 'and nothing went wrong');
});

test('a Kiro wash with no store still washes, carrying the summary only, and warns with a code', async (t) => {
  const r = fixture(t, { withStore: false });
  await r.warm();
  const result = await washSession(r.manager, 'k1', { timeoutMs: normalCommandTimeoutMs(8000), onProgress() {} });
  assert.equal(result.status, 'done');
  const head = fs.readFileSync(r.rt.currentOpeningHandoffFile(), 'utf8');
  assert.ok(head.includes('交接里没有口令'));
  assert.ok(!head.includes(readChatTail.HEADER), 'nothing to carry');
  const warnings = r.warnings().map(entry => entry.text);
  assert.ok(warnings.some(text => text.includes('wash chat tail unavailable: no_store')), warnings.join('\n'));
});

test('a Kiro wash on a session with nothing said yet carries no stretch and says why', async (t) => {
  const r = fixture(t);
  await r.warm();
  const result = await washSession(r.manager, 'k1', { timeoutMs: normalCommandTimeoutMs(8000), onProgress() {} });
  assert.equal(result.status, 'done');
  assert.ok(!fs.readFileSync(r.rt.currentOpeningHandoffFile(), 'utf8').includes(readChatTail.HEADER));
  const warnings = r.warnings().map(entry => entry.text);
  assert.ok(warnings.some(text => text.includes('wash chat tail unavailable: no_messages')), warnings.join('\n'));
});

test('a Kiro wash whose store throws still washes, and the warn names the failure only', async (t) => {
  const r = fixture(t, { storeThrows: true });
  await r.warm();
  const result = await washSession(r.manager, 'k1', { timeoutMs: normalCommandTimeoutMs(8000), onProgress() {} });
  assert.equal(result.status, 'done');
  assert.ok(!fs.readFileSync(r.rt.currentOpeningHandoffFile(), 'utf8').includes(readChatTail.HEADER));
  const warnings = r.warnings().map(entry => entry.text).join('\n');
  assert.ok(warnings.includes('wash chat tail unavailable'), warnings);
  assert.ok(!warnings.includes('disk on fire'), 'the store error text can carry rows; only a code is logged');
});