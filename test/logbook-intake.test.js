// logbook-intake.test.js — console-intake acceptance: every former console line lands in the
// logbook (right level/agent/kind), is mirrored to the console exactly once, and the
// six utterances that the first logbook half also recorded stay a single line.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('events');
const { createFakeProcess: fakeProcess } = require('./fixtures/pi-fixture');

const { LogBook, FILE_NAME, createSay } = require('../src/lib/logbook');
const { createArchive } = require('../src/lib/archive');
const { createNotifier } = require('../src/lib/notify');
const { createRequireToken } = require('../src/lib/require-token');
const { AgentManager } = require('../src/lib/agent-manager');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { normalizeAgent } = require('../src/config');
const { buildIdentity } = require('../src/lib/identity');

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mou151-intake-'));
}

function readLines(dir) {
  const file = path.join(dir, FILE_NAME);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/** A mirrored book plus collectors proving each utterance hits the console once. */
function makeBook(t, dir, { close = true } = {}) {
  const prints = { log: [], warn: [], error: [] };
  t.mock.method(console, 'log', (line) => prints.log.push(String(line)));
  t.mock.method(console, 'warn', (line) => prints.warn.push(String(line)));
  t.mock.method(console, 'error', (line) => prints.error.push(String(line)));
  const book = new LogBook(dir, { mirror: true });
  if (close) t.after(() => book.close());
  return { book, prints };
}

function printed(prints, level) {
  return prints[level];
}

// ---------- the thirteen files, one utterance each ----------

test('archive: a failed append is logged and printed once', async (t) => {
  const dir = makeDir();
  const { book, prints } = makeBook(t, dir);
  const archive = createArchive(dir, { logbook: book });   // a directory: append must fail
  archive.append('human', 'hello');
  const lines = readLines(dir);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].kind, 'archive');
  assert.equal(lines[0].level, 'error');
  assert.equal(lines[0].agent, null);
  assert.match(lines[0].text, /append failed: /);
  assert.deepEqual(printed(prints, 'error'), [`[archive] ${lines[0].text}`]);
});

test('notify: none-send and webhook failure use their own levels', async (t) => {
  const dir = makeDir();
  const { book, prints } = makeBook(t, dir);
  const none = createNotifier({ type: 'none' }, { logbook: book });
  await none.send('APP-001', 'a body longer than the cap gets clipped here');
  const webhook = createNotifier({ type: 'webhook', url: 'http://127.0.0.1:1/dead' }, { logbook: book });
  await webhook.send('APP-001', 'body');
  const lines = readLines(dir);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].kind, 'notify');
  assert.equal(lines[0].level, 'info');
  assert.match(lines[0].text, /^APP-001: /);
  assert.equal(lines[1].kind, 'notify');
  assert.equal(lines[1].level, 'error');
  assert.match(lines[1].text, /webhook failed: /);
  assert.deepEqual(printed(prints, 'log'), [`[notify] ${lines[0].text}`]);
  assert.deepEqual(printed(prints, 'error'), [`[notify] ${lines[1].text}`]);
});

test('require-token: unreadable token and a 401 are logged with the fingerprint only', async (t) => {
  const dir = makeDir();
  const { book, prints } = makeBook(t, dir);
  const broken = createRequireToken({ loadToken: () => { throw new Error('no token file') }, logbook: book });
  const res = { status: () => ({ json: () => {} }) };
  broken({ headers: {} }, res, '/api/x');
  const gate = createRequireToken({ loadToken: () => 'the-real-token', logbook: book });
  gate({ headers: { authorization: 'Bearer wrong-token-here' } }, res, '/api/y');
  const lines = readLines(dir);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].kind, 'auth');
  assert.equal(lines[0].level, 'error');
  assert.match(lines[0].text, /cannot read token \(no token file\)/);
  assert.equal(lines[1].kind, 'auth');
  assert.equal(lines[1].level, 'warn');
  assert.match(lines[1].text, /^401 \/api\/y presented=[0-9a-f]{6}$/);
  assert.ok(!lines[1].text.includes('wrong-token-here'), 'never the token itself');
  assert.deepEqual(printed(prints, 'warn'), [`[auth] ${lines[1].text}`]);
});

test('agent-manager: refusing an unlisted remote names the manager kind', async (t) => {
  const dir = makeDir();
  const { book, prints } = makeBook(t, dir);
  const manager = new AgentManager([], { dataDir: dir, logbook: book });
  assert.equal(manager.registerRemote('ghost'), false);
  const lines = readLines(dir);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].kind, 'manager');
  assert.equal(lines[0].level, 'warn');
  assert.match(lines[0].text, /remote "ghost" is not in the roster/);
  assert.deepEqual(printed(prints, 'warn'), [`[manager] ${lines[0].text}`]);
});

test('lifetick: a failed wake send is logged through the book', async (t) => {
  const dir = makeDir();
  const { book, prints } = makeBook(t, dir);
  const createLifetick = require('../src/lib/lifetick');
  const timers = [];
  const clock = { setTimeout: (fn) => { timers.push(fn); return { unref() {} }; }, clearTimeout: () => {} };
  const manager = {
    get: () => ({ id: 'mouse', transport: 'local', lifetick: true, wakeMessage: 'wake' }),
    canReplace: () => true,
    sendBackgroundMessage: () => Promise.reject(new Error('window gone')),
  };
  const tick = createLifetick({ manager, clock, logbook: book });
  tick.humanMessage('mouse');
  assert.equal(timers.length, 1, 'the wake timer is armed');
  await timers[0]();
  await new Promise((resolve) => setImmediate(resolve));
  const lines = readLines(dir);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].kind, 'lifetick');
  assert.equal(lines[0].level, 'warn');
  assert.equal(lines[0].agent, 'mouse', 'the known window id rides the agent field, not only the text');
  assert.equal(lines[0].text, 'window gone');
  assert.deepEqual(printed(prints, 'warn'), ['[mouse] window gone']);
});

test('seats: a failed seat link is logged through the injected book', async (t) => {
  const dir = makeDir();
  const { book, prints } = makeBook(t, dir);
  const prepareFactorySeats = require('../src/lib/factory-seats');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mou151-seats-'));
  prepareFactorySeats(root, null, {
    link: () => { const e = new Error('readonly fs'); e.code = 'EROFS'; throw e; },
    logbook: book,
  });
  const lines = readLines(dir);
  assert.equal(lines.length, 1, 'the companion link failure gets its own line');
  for (const line of lines) {
    assert.equal(line.kind, 'seats');
    assert.equal(line.level, 'warn');
    assert.match(line.text, /EROFS readonly fs/);
  }
  assert.equal(printed(prints, 'warn').length, 1);
  assert.ok(printed(prints, 'warn').every((line) => line.startsWith('[seats] ')));
});

test('dispatch: a throwing freshness check is logged with the agent tag', async (t) => {
  const dir = makeDir();
  const { book, prints } = makeBook(t, dir);
  const { createDispatcher } = require('../src/lib/dispatch');
  const manager = {
    list: () => [{ id: 'kimi', transport: 'remote' }],
    get: () => ({ id: 'kimi', transport: 'remote' }),
    remotes: new Map([['kimi', { online: true, sendFn: () => Promise.resolve({ text: 'ok' }) }]]),
    waitForRemote: () => Promise.resolve(true),
  };
  const dispatcher = createDispatcher({
    manager,
    identity: buildIdentity(manager.list()),
    hub: { broadcast: () => {}, post: () => {} },
    workspace: { canWork: () => true },
    config: {},
    logbook: book,
  });
  dispatcher.dispatchMentions('@kimi hello', 'human', {
    freshness: () => { throw new Error('stale check exploded'); },
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const lines = readLines(dir);
  // the dispatcher's staleness check on the remote path: the throw is delivered anyway
  const hits = lines.filter((line) => line.kind === 'dispatch');
  assert.equal(hits.length, 1);
  for (const hit of hits) {
    assert.equal(hit.level, 'error');
    assert.equal(hit.agent, 'kimi');
    assert.match(hit.text, /freshness check threw, delivering anyway: stale check exploded/);
  }
  assert.deepEqual(printed(prints, 'error'), hits.map((hit) => `[kimi] ${hit.text}`));
});

// ---------- nudge: both fault-tolerant paths report through the book ----------

test('nudge: unreadable logs and a failed backoff note are logged, not thrown', async (t) => {
  const dir = makeDir();
  const { book, prints } = makeBook(t, dir);
  const { runNudgeRound, createNudgePacer } = require('../src/lib/nudge');
  const say = createSay({ logbook: book, kind: 'nudge' });
  const order = {
    id: 'APP-1', status: 'in_progress', assignee: 'worker',
    timeline: '[]', updated_at: '2026-01-01 00:00:00',
  };
  const workspace = { isSelfManaged: () => false, mergeGate: null };
  const pacer = createNudgePacer(
    { baseIntervalMs: 60_000, backoffCapMs: 600_000, backoffAfter: 1 },
    new Map([['worker', { strikes: 0, lastNudgeAt: 0, watched: null, pending: true }]]),
  );
  runNudgeRound({
    listByStatus: (status) => (status === 'in_progress' ? [order] : []),
    now: Date.now(),
    pacer,
    lastNudged: new Map(),
    send: () => true,
    writeNote: () => { throw new Error('db locked'); },
    logsOf: () => { throw new Error('logs gone'); },
    workspace,
    idleMsByStatus: { in_progress: 0 },
    normalizeAgentId: (id) => id,
    backoffCapMs: 600_000,
    say,
  });
  await new Promise((resolve) => setImmediate(resolve));
  const lines = readLines(dir);
  // logsOf is read once for the due check and once more when pacer.record snapshots
  // the round, so the read fault is reported twice; the failed note write, once.
  assert.equal(lines.length, 3, 'both fault paths land, the round completes');
  const readFails = lines.filter((line) => line.text.includes('could not read logs for APP-1: logs gone'));
  const noteFails = lines.filter((line) => line.text.includes('could not append a backoff note to APP-1: db locked'));
  assert.equal(readFails.length, 2, JSON.stringify(lines.map((line) => line.text)));
  assert.equal(noteFails.length, 1);
  for (const line of lines) {
    assert.equal(line.kind, 'nudge');
    assert.equal(line.level, 'error');
    assert.equal(line.agent, null, 'a scheduler fault is the server speaking, not one agent');
  }
  const printedErrors = printed(prints, 'error');
  assert.ok(printedErrors.includes(`[nudge] ${readFails[0].text}`));
  assert.ok(printedErrors.includes(`[nudge] ${noteFails[0].text}`));
});

test('nudge: a standalone round without a book still prints and never throws', async (t) => {
  const { runNudgeRound, createNudgePacer } = require('../src/lib/nudge');
  const order = {
    id: 'APP-2', status: 'in_progress', assignee: 'worker',
    timeline: '[]', updated_at: '2026-01-01 00:00:00',
  };
  const workspace = { isSelfManaged: () => false, mergeGate: null };
  const pacer = createNudgePacer({ baseIntervalMs: 60_000, backoffCapMs: 600_000, backoffAfter: 1 });
  const out = runNudgeRound({
    listByStatus: (status) => (status === 'in_progress' ? [order] : []),
    now: Date.now(),
    pacer,
    lastNudged: new Map(),
    send: () => true,
    writeNote: () => {},
    logsOf: () => { throw new Error('logs gone'); },
    workspace,
    idleMsByStatus: { in_progress: 0 },
    normalizeAgentId: (id) => id,
    backoffCapMs: 600_000,
  });
  assert.ok(out, 'a bookless round still returns its report');
});

// ---------- meeting: delivery failures carry the member they could not reach ----------

test('meeting: a failed mention dispatch is tagged with the member', async (t) => {
  const dir = makeDir();
  const { book, prints } = makeBook(t, dir);
  const { MeetingService } = require('../src/lib/meeting-service');
  const store = {
    meeting: {
      get: {
        get: (id) => ({
          id, topic: 't', initiator: 'human',
          members: JSON.stringify(['worker-a', 'worker-b']),
          status: 'active', created_at: '', metadata: null,
        }),
      },
    },
    msg: {
      latestId: { get: () => ({ id: 5 }) },
      after: {
        all: () => [{
          id: 6, ts: 'x', role: 'user', content: 'hi',
          metadata: JSON.stringify({ sender: 'worker-b' }),
        }],
      },
    },
    transaction: (fn) => fn,
  };
  const svc = new MeetingService({
    store,
    identity: { normalizeAgentId: (id) => id, displayNameOf: (id) => id },
    manager: {},
    dispatcher: { deliverTo: () => Promise.reject(new Error('worker offline')) },
    meetingsDir: dir,
    now: () => new Date(),
    idFactory: () => 'x',
    publishRequest: () => {},
    logbook: book,
  });
  await svc.queueMention('m-1', 'worker-a');
  const lines = readLines(dir);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].kind, 'meeting');
  assert.equal(lines[0].level, 'error');
  assert.equal(lines[0].agent, 'worker-a', 'the member it could not reach rides the agent field');
  assert.match(lines[0].text, /m-1 mention dispatch failed: worker offline/);
  assert.deepEqual(printed(prints, 'error'), [`[worker-a] ${lines[0].text}`]);
});

test('meeting: a failed rejection delivery is tagged with the requester', async (t) => {
  const dir = makeDir();
  const { book, prints } = makeBook(t, dir);
  const { MeetingService } = require('../src/lib/meeting-service');
  const store = {
    meetingRequest: {
      get: {
        get: (id) => ({
          id, topic: 't', requester: 'worker-r', members: '[]', reason: '',
          status: 'pending', created_at: '', resolved_at: null,
          decision_reason: null, meeting_id: null, metadata: null,
        }),
      },
      reject: { run: () => ({ changes: 1 }) },
    },
    transaction: (fn) => fn,
  };
  const svc = new MeetingService({
    store,
    identity: { normalizeAgentId: (id) => id, displayNameOf: (id) => id },
    manager: {},
    dispatcher: { deliverTo: () => { throw new Error('requester gone'); } },
    meetingsDir: dir,
    now: () => new Date(),
    idFactory: () => 'x',
    publishRequest: () => {},
    logbook: book,
  });
  svc.rejectMeetingRequest('req-1', 'no');
  const lines = readLines(dir);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].kind, 'meeting');
  assert.equal(lines[0].level, 'error');
  assert.equal(lines[0].agent, 'worker-r', 'the requester it could not tell rides the agent field');
  assert.match(lines[0].text, /rejection delivery failed: requester gone/);
  assert.deepEqual(printed(prints, 'error'), [`[worker-r] ${lines[0].text}`]);
});

// ---------- telegram: a failed attachment send ----------

test('telegram: a failed reply-attachment send is logged with its own kind', async (t) => {
  const dir = makeDir();
  const { book, prints } = makeBook(t, dir);
  const TelegramBotBridge = require('../src/lib/telegram-bot-bridge');
  const attachment = path.join(dir, 'proof.txt');
  fs.writeFileSync(attachment, 'proof');
  const bridge = new TelegramBotBridge({
    config: { get: () => ({ token: 'tok', chatId: 1 }) },
    fetchImpl: async () => ({ ok: false, json: async () => ({ ok: false }) }),
    logbook: book,
  });
  const sent = await bridge.send('mouse', '', [{ path: attachment, type: 'text/plain', name: 'proof.txt' }]);
  assert.equal(sent, false);
  const lines = readLines(dir);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].kind, 'telegram');
  assert.equal(lines[0].level, 'error');
  assert.equal(lines[0].agent, null);
  assert.match(lines[0].text, /sendDocument failed for reply attachment 1/);
  assert.deepEqual(printed(prints, 'error'), [`[telegram] ${lines[0].text}`]);
});

// ---------- group: a failed archive append after a committed send ----------

test('group: a failed archive append is logged, the send itself stands', async (t) => {
  const dir = makeDir();
  const { book, prints } = makeBook(t, dir);
  const express = require('express');
  const { createGroupRouter } = require('../src/routes/group');
  const record = { sender: 'human', content: 'hello' };
  const hub = {
    postRecord: () => record,
    store: { transaction: (fn) => fn },
    archive: { append: () => { throw new Error('archive full'); } },
    broadcastRecord: () => {},
  };
  const app = express();
  app.use(express.json());
  app.use(createGroupRouter({
    hub,
    dispatcher: { dispatchMentions: () => [] },
    identity: { normalizeAgentId: value => value, computeMentionTargets: () => [] },
    requireToken: (req, res, next) => next(),
    attachmentDir: dir,
    logbook: book,
  }));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const port = server.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/api/group/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'hello' }),
  });
  assert.equal(res.status, 200, 'an archive fault must not fail the committed send');
  const lines = readLines(dir);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].kind, 'group');
  assert.equal(lines[0].level, 'error');
  assert.match(lines[0].text, /archive failed: archive full/);
  assert.deepEqual(printed(prints, 'error'), [`[group] ${lines[0].text}`]);
});

// ---------- remote bridge: worker connect and disconnect ----------

test('remote bridge: worker registered and gone land in the book', async (t) => {
  const dir = makeDir();
  const { book, prints } = makeBook(t, dir);
  const { createRemoteBridge } = require('../src/ws/remote-bridge');
  const manager = {
    get: (id) => ({ id, transport: 'remote' }),
    registerRemote: () => true,
    unregisterRemote: () => {},
  };
  const bridge = createRemoteBridge({
    manager,
    requireTokenValue: () => true,
    logbook: book,
  });
  t.after(() => bridge.stop());
  const ws = new EventEmitter();
  ws.send = () => {};
  ws.isAlive = true;
  bridge.wss.emit('connection', ws);
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'register', agents: ['w1'] })));
  ws.emit('close');
  await new Promise((resolve) => setImmediate(resolve));
  const lines = readLines(dir);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].kind, 'bridge');
  assert.equal(lines[0].level, 'info');
  assert.match(lines[0].text, /worker registered: w1/);
  assert.equal(lines[1].kind, 'bridge');
  assert.match(lines[1].text, /worker gone: w1/);
  assert.deepEqual(printed(prints, 'log'), lines.map((line) => `[bridge] ${line.text}`));
});

// ---------- agent-runtime: all eleven utterances ----------

function makeRuntime(t, book, over = {}) {
  const dir = makeDir();
  const procs = [];
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'claude', workDir: dir,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000, ...over,
  });
  const rt = new AgentRuntime(cfg, {
    dataDir: dir,
    logbook: book,
    spawn: () => { const proc = fakeProcess(); procs.push(proc); return proc; },
  });
  // The same wiring the server applies to manager-forwarded events; without it the
  // twin-skip assertions below would pass with events never reaching the book at all.
  rt.on('flow', (event) => book.recordFlow(event));
  rt.on('log', (event) => book.recordAgentLog(
    event && typeof event === 'object' && event.agent === undefined ? { agent: 'tester', ...event } : event,
  ));
  // destroy before close, in one hook: a turn still in flight gets its ending written
  // to an open book (after hooks run in registration order).
  t.after(() => { rt.destroy(); book.close(); });
  return { rt, procs, dir };
}

test('agent-runtime: each of the eleven utterances lands once, tagged and leveled', async (t) => {
  const cases = [
    ['starting', (rt) => rt.start(), 'starting claude (new session)', 'info'],
    ['process error', (rt, procs) => { rt.start(); procs[0].emit('error', new Error('spawn died')); }, 'process error: spawn died', 'error'],
    ['repeated crashes', (rt, procs) => { rt._restartCount = 2; rt._sessionLedger.sessionId = 'sess-x'; rt.start(); procs[0].emit('close', 3); }, 'repeated crashes — dropping session and starting clean', 'warn'],
    ['restarting countdown', async (rt) => {
      rt.start();
      const job = rt.send('hang', { source: 'dm' });
      job.catch(() => {});
      await new Promise((resolve) => setImmediate(resolve));
      rt._killAndRestart('no output for 1min');
    }, 'restarting in 2000ms (attempt 1)', 'info'],
    ['killing a wedged process', async (rt) => {
      rt.start();
      const job = rt.send('hang', { source: 'dm' });
      job.catch(() => {});
      await new Promise((resolve) => setImmediate(resolve));
      rt._killAndRestart('no output for 1min');
    }, 'no output for 1min — killing process', 'warn'],
    ['idle standing down', async (rt) => {
      const local = rt;
      local.cfg = { ...local.cfg, idleTimeoutMs: 5 };
      local.start();
      await new Promise((resolve) => setTimeout(resolve, 15));
    }, 'standing down', 'info'],
    ['session save failed', (rt) => {
      rt._sessionLedger.file.filePath = rt.dataDir;
      rt._saveSession();
    }, 'session save failed: ', 'error'],
    ['unsolicited failure', (rt) => rt._handleSignal({ type: 'failure', message: 'stray failure' }), 'unsolicited failure discarded: stray failure', 'warn'],
    ['unsolicited result', (rt) => rt._handleSignal({ type: 'done', text: 'stray' }), 'unsolicited result, 5 chars discarded', 'warn'],
    ['freshness threw', (rt) => {
      const work = rt.send('x', { source: 'dm', freshness: () => { throw new Error('fresh boom'); } });
      work.catch(() => {});
    }, 'freshness check threw, delivering anyway: fresh boom', 'error'],
    ['dropping stale', async (rt) => {
      const result = await rt.send('y', { source: 'dm', freshness: () => ({ skip: true, reason: 'too old' }) });
      assert.equal(result.skipped, 'stale');
    }, 'dropping stale message: too old', 'info'],
  ];

  for (const [name, act, needle, level] of cases) {
    await t.test(name, async (t2) => {
      const dir = makeDir();
      const { book, prints } = makeBook(t2, dir, { close: false });
      const { rt, procs } = makeRuntime(t2, book);
      if (name === 'idle standing down') {
        // idle timer needs a short timeout from the start
      }
      await act(rt, procs);
      await new Promise((resolve) => setImmediate(resolve));

      const lines = readLines(dir);
      const hits = lines.filter((line) => line.text.includes(needle));
      assert.equal(hits.length, 1, `"${needle}" must land exactly once`);
      assert.equal(hits[0].level, level);
      assert.equal(hits[0].agent, 'tester');
      assert.equal(hits[0].kind, 'runtime');

      const all = [...prints.log, ...prints.warn, ...prints.error];
      const printedHits = all.filter((line) => line.includes(needle));
      assert.equal(printedHits.length, 1, `"${needle}" must be printed exactly once`);
      assert.ok(printedHits[0].startsWith('[tester] '), 'announced with the agent tag');

      // no 148 event twin leaked back in for these utterances
      for (const twin of ['process error · spawn died',
        'process crashed repeatedly · session discarded and restarted',
        'no output for 1min，窗口已停掉重起']) {
        assert.equal(lines.filter((line) => line.text === twin).length, 0, `twin "${twin}" stays out`);
      }
      assert.equal(lines.filter((line) => ['process-start', 'restart-scheduled', 'idle-shutdown'].includes(line.kind)).length, 0);
    });
  }
});

test('agent-runtime: a whole-window kill says why in Chinese in the chat; the book keeps the say line only', async (t) => {
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const toolUse = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: {} }] } };
  const cases = [
    ['a running command went quiet and the interrupt was not answered', {}, async (rt, procs, timers) => {
      procs[0].say(toolUse);
      await settle();
      timers.tick(60_000);
      await settle();
      timers.tick(30_000);
    }, '最后那条命令 1 分钟没输出', 'no output for 1min — killing process'],
    ['the model never answered', {}, (rt, procs, timers) => timers.tick(60_000),
      '1 分钟没等到模型回话', 'no output for 1min — killing process'],
    ['no step finished', { turnIdleMs: 600_000, turnHardMs: 60_000 }, (rt, procs, timers) => timers.tick(60_000),
      '1 分钟没走完一步', 'no step finished for 1min — killing process'],
    ['the ready handshake never came back', {}, (rt) => rt._killAndRestart('起不来：握手没回', { readyHandshake: true }),
      '起不来：握手没回', '起不来：握手没回 — killing process'],
    ['the App cancels a session change turn of a per-turn brain', { runner: 'exec', exec: { command: 'fake-cli', args: [] } },
      (rt, procs, timers, token) => assert.equal(rt.cancelSessionChangeWork(token, 'session change ended'), 1),
      '换会话', 'session change ended — killing process'],
  ];
  for (const [name, over, act, said, sayLine] of cases) {
    await t.test(name, async (t2) => {
      t2.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
      const dir = makeDir();
      const { book } = makeBook(t2, dir, { close: false });
      const { rt, procs } = makeRuntime(t2, book, over);
      const flows = [];
      rt.on('flow', (event) => flows.push(event));
      if (rt.runner.persistent) rt.start();
      const token = rt.runner.persistent ? null : rt.beginSessionChange();
      const job = token ? rt.send('write the handoff', { source: 'wash', sessionChangeToken: token })
        : rt.send('hang', { source: 'dm' });
      job.catch(() => {});
      await settle();
      await act(rt, procs, t2.mock.timers, token);
      await settle();
      await assert.rejects(job);

      const chat = flows.filter((event) => event.kind === 'process-error' && event.text.endsWith('，窗口已停掉重起'));
      assert.deepEqual(chat.map((event) => event.text), [`${said}，窗口已停掉重起`]);
      assert.equal(flows.some((event) => /process killed/.test(event.text)), false);
      const lines = readLines(dir);
      assert.equal(lines.filter((line) => line.text.includes(sayLine)).length, 1, 'the say side lands once');
      assert.equal(lines.filter((line) => line.text.includes('窗口已停掉重起')).length, 0, 'the chat twin stays out');
      t2.mock.timers.reset();
    });
  }
});

// ---------- two real backends in one process keep their own books ----------

function serverConfig(dir, token) {
  const tokenFile = path.join(dir, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  return {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'mousecrew.db'),
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    tokenFile, crewMcp: { url: 'unused', tokenFile }, projects: [],
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
  };
}

test('two real backends in one process write only to their own book', async (t) => {
  const { build } = require('../src/server');
  const dirA = makeDir();
  const dirB = makeDir();
  const a = build({ config: serverConfig(dirA, 'two-servers-a'), agents: [], roster: [] });
  const b = build({ config: serverConfig(dirB, 'two-servers-b'), agents: [], roster: [] });
  t.after(async () => {
    for (const ctx of [a, b]) {
      ctx.meetings.detach();
      ctx.projectDocuments.detach();
      ctx.hub.detach();
      ctx.dispatcher.detach();
      ctx.lifetick.stop();
      ctx.telegram.destroy();
      ctx.manager.destroyAll();
      ctx.logbook.close();
      await ctx.store.close();
    }
  });
  await a.notifier.send('APP-A', 'only A should hold this');
  await b.notifier.send('APP-B', 'only B should hold this');
  const linesA = readLines(dirA).map((line) => line.text);
  const linesB = readLines(dirB).map((line) => line.text);
  assert.ok(linesA.some((text) => text.startsWith('APP-A: ')), JSON.stringify(linesA));
  assert.ok(linesB.some((text) => text.startsWith('APP-B: ')), JSON.stringify(linesB));
  assert.ok(!linesA.some((text) => text.startsWith('APP-B: ')), 'A never sees B');
  assert.ok(!linesB.some((text) => text.startsWith('APP-A: ')), 'B never sees A');
});

// ---------- factory seats: warnings before the book exists are caught up ----------

test('a seat warning at boot lands in the book once the book exists, printed exactly once', async (t) => {
  const prints = { log: [], warn: [], error: [] };
  t.mock.method(console, 'log', (line) => prints.log.push(String(line)));
  t.mock.method(console, 'warn', (line) => prints.warn.push(String(line)));
  t.mock.method(console, 'error', (line) => prints.error.push(String(line)));

  const root = makeDir();
  const data = path.join(root, 'data');
  const workspaceRoot = path.join(root, 'workspaces');
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(workspaceRoot, { recursive: true });
  // the companion seat cannot become a directory: a file already sits in its place
  fs.writeFileSync(path.join(workspaceRoot, 'companion'), 'in the way');

  const tokenFile = path.join(data, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'intake-seats' }), { mode: 0o600 });
  const configFile = path.join(data, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({
    host: '127.0.0.1', port: 0,
    dbPath: path.join(data, 'mousecrew.db'),
    archivePath: path.join(data, 'archive.jsonl'),
    projectsDir: path.join(data, 'projects'),
    tokenFile,
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: true },
  }));
  const agentsFile = path.join(data, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({
    agents: [
      { id: 'term', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
      { id: 'w1', transport: 'remote', repos: ['server'] },
    ],
  }));

  const { start } = require('../src/server');
  const ctx = start({ root: data, configFile, agentsFile, workspaceRoot });
  t.after(async () => {
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.lifetick.stop();
    ctx.telegram.destroy();
    ctx.manager.destroyAll();
    if (ctx.server.closeAllConnections) ctx.server.closeAllConnections();
    await new Promise(resolve => ctx.server.close(resolve));
    ctx.logbook.close();
    await ctx.store.close();
  });

  const seatLines = readLines(data).filter((line) => line.kind === 'seats');
  assert.equal(seatLines.length, 1, 'the caught-up warning is one book line');
  assert.equal(seatLines[0].level, 'warn');
  assert.equal(seatLines[0].agent, null);
  assert.match(seatLines[0].text, /companion/);
  assert.ok(
    Date.parse(seatLines[0].ts) <= Date.parse(readLines(data).at(-1).ts),
    'the line keeps the moment it was first said',
  );

  // the production entry wires the book into the worker bridge too
  const ws = new EventEmitter();
  ws.send = () => {};
  ws.isAlive = true;
  ctx.bridge.wss.emit('connection', ws);
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'register', agents: ['w1'] })));
  await new Promise((resolve) => setImmediate(resolve));
  const bridgeLines = readLines(data).filter((line) => line.kind === 'bridge');
  assert.equal(bridgeLines.length, 1, 'worker registration reaches the book through the real wiring');
  assert.match(bridgeLines[0].text, /worker registered: w1/);

  const screenHits = [...prints.log, ...prints.warn, ...prints.error]
    .filter((line) => line.includes('[seats]') && line.includes('companion'));
  assert.equal(screenHits.length, 1, 'printed exactly once — the catch-up write stays silent');
});

test('a seat warning with a broken config stays screen-only, exits non-zero, writes no book', async (t) => {
  // the real direct-run entry reads <cwd>/config.json and seats under <home>/mousecrew
  const root = makeDir();
  const cwd = path.join(root, 'cwd');
  const home = path.join(root, 'home');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.join(home, 'mousecrew'), { recursive: true });
  fs.writeFileSync(path.join(home, 'mousecrew', 'companion'), 'in the way');
  fs.writeFileSync(path.join(cwd, 'config.json'), '{ not json');
  fs.writeFileSync(path.join(cwd, 'agents.json'), JSON.stringify({ agents: [] }));

  const { spawnSync } = require('node:child_process');
  // Windows resolves os.homedir() from USERPROFILE, and the app data dirs from
  // APPDATA / LOCALAPPDATA; all of them must point at the same pretend home.
  const appData = path.join(home, 'AppData');
  fs.mkdirSync(path.join(appData, 'Roaming'), { recursive: true });
  fs.mkdirSync(path.join(appData, 'Local'), { recursive: true });
  const run = spawnSync(process.execPath, [path.join(__dirname, '../src/server.js')], {
    cwd,
    env: {
      HOME: home, USERPROFILE: home,
      APPDATA: path.join(appData, 'Roaming'), LOCALAPPDATA: path.join(appData, 'Local'),
      PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP,
    },
    encoding: 'utf8',
  });
  assert.notEqual(run.status, 0, `boot must fail:\n${run.stdout}\n${run.stderr}`);
  const screen = `${run.stdout}\n${run.stderr}`;
  const seatHits = screen.split('\n').filter((line) => line.includes('[seats]') && line.includes('companion'));
  assert.equal(seatHits.length, 1, `the seat warning prints once:\n${screen}`);
  assert.match(screen, /startup refused/, 'and the refusal follows on the screen');
  const books = [];
  for (const entry of fs.readdirSync(cwd, { recursive: true })) {
    if (String(entry).endsWith('server-log.jsonl')) books.push(String(entry));
  }
  assert.deepEqual(books, [], 'no book without a config');
});

test('a runtime with no logbook still prints exactly as before', async (t) => {
  const prints = [];
  t.mock.method(console, 'log', (line) => prints.push(String(line)));
  const dir = makeDir();
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'claude', workDir: dir,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  });
  const procs = [];
  const rt = new AgentRuntime(cfg, {
    dataDir: dir,
    spawn: () => { const proc = fakeProcess(); procs.push(proc); return proc; },
  });
  t.after(() => rt.destroy());
  rt.start();
  assert.deepEqual(prints, ['[tester] starting claude (new session)']);
  assert.equal(readLines(dir).length, 0, 'no book was created');
});
