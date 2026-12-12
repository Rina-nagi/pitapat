'use strict';

// ACP windows cannot fork, so the App copies the stored session under a new id and a second
// process loads the copy to write the handoff ahead of the wash. Real AgentManager and real
// processes; only the CLIs are fakes that keep sessions the way the families do (Kiro's JSON +
// JSONL pair, Antigravity's sqlite per conversation plus its exit-time index).

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { DatabaseSync } = require('node:sqlite');
const { normalizeAgent } = require('../src/config');
const { open } = require('../src/db');
const { AgentManager } = require('../src/lib/agent-manager');
const AcpHandoffPrewrite = require('../src/lib/acp-handoff-prewrite');
const washSession = require('../src/lib/session-wash');
const readChatTail = require('../src/lib/chat-tail');
const washDirectories = require('../kit/core/wash-dirs/washDirectories');
const { createWindowsProcessTracker, normalCommandTimeoutMs } = require('./windows-fake-command');
const createFixtureCommand = require('./fixture-command.cjs');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const acpHomeEnv = require('./fixtures/acp-home-env.cjs');

const FAKES = {
  kiro: { name: 'kiro-cli', file: path.join(__dirname, 'fixtures/fake-acp-agent.js'), allow: 'once-7', deny: 'deny-7' },
  antigravity: { name: 'agy', file: path.join(__dirname, 'fixtures/fake-antigravity-acp.js'), allow: 'yes', deny: 'no' },
};
const LIMIT = 40000;

async function until(check, diagnostic = () => null, ms = 20000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const value = check();
    if (value) return value;
    await delay(20);
  }
  assert.fail(`did not settle: ${JSON.stringify(diagnostic())}`);
}
const rows = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []);
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function fixture(t, { provider = 'kiro', control = {}, compactKind } = {}) {
  const { root: dir, home } = temporaryRoot(t);
  const work = path.join(dir, 'work');
  fs.mkdirSync(work);
  const controlFile = path.join(dir, 'control.json'), wire = path.join(dir, 'wire.jsonl');
  const fake = FAKES[provider];
  const command = createFixtureCommand(dir, fake.name, fake.file);
  const tracking = createWindowsProcessTracker(t, command);
  fs.writeFileSync(controlFile, JSON.stringify({ model: 'fixture-current', window: 200000, percentage: 8.17,
    marker: 'PREWRITTEN-MARKER', handoffCarriesTurns: true, ...control }));
  const store = open(path.join(dir, 'db.sqlite'));
  const row = { id: 'k1', transport: 'local', runner: 'acp', workDir: work, permissions: 'never',
    idleTimeoutMs: 60000, turnIdleMs: 60000, turnHardMs: 120000, env: acpHomeEnv(home),
    ...(compactKind ? { compactKind } : {}),
    acp: { provider, command, env: { ...acpHomeEnv(home), ACP_FIXTURE_CONTROL: controlFile, ACP_FIXTURE_LOG: wire } } };
  const children = [], logs = [], failures = [];
  const spawnChild = (binary, args, options) => {
    const child = spawn(binary, args, options);
    children.push({ child, args });
    return tracking.track(child, 'acp prewrite fixture');
  };
  const manager = new AgentManager([normalizeAgent(row)], { dataDir: dir, store, spawn: spawnChild,
    acpQuotas: { kiro: { get: async () => null } } });
  manager.on('log', event => logs.push(event.message));
  manager.on('handoff-prewrite:failure', event => failures.push(event));
  const live = () => children.filter(({ child }) => child.exitCode === null && child.signalCode === null);
  t.after(async () => {
    const closed = live().map(({ child }) => once(child, 'close'));
    await tracking.wait(() => manager.destroyAll());
    for (const { child } of live()) child.kill('SIGKILL');
    await Promise.all(closed);
    store.close();
  });
  const dataRoot = provider === 'kiro' ? path.join(home, '.kiro', 'sessions', 'cli') : path.join(home, '.gemini', 'antigravity-cli');
  const r = {
    dir, home, work, wire, store, manager, children, logs, failures, dataRoot, spawn: spawnChild,
    get rt() { return manager.runtime('k1'); },
    get cfg() { return manager.get('k1'); },
    configure(change) { fs.writeFileSync(controlFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(controlFile, 'utf8')), ...change })); },
    incoming(method) { return rows(wire).filter(item => item.direction === 'in' && item.value.method === method).map(item => item.value); },
    loadedCopy() { return r.incoming('session/load').at(-1)?.params.sessionId; },
    prompts() { return r.incoming('session/prompt').map(value => ({ sessionId: value.params.sessionId, text: value.params.prompt[0].text })); },
    answers() {
      return Object.fromEntries(rows(wire).filter(item => item.kind === 'extra-answer').map(item => [item.label, item.optionId]));
    },
    // The window's own process is spawned first; the prewrite process is the next one, before any
    // restart the wash causes.
    prewriteChild() { return children[1]; },
    ledger() {
      const directory = path.join(dir, 'handoff-prewrite-copies', 'k1');
      return fs.existsSync(directory) ? fs.readdirSync(directory) : [];
    },
    copyLeft(copyId) {
      if (provider === 'kiro') return fs.existsSync(r.dataRoot) ? fs.readdirSync(r.dataRoot).filter(name => name.startsWith(copyId)) : [];
      const left = [];
      for (const entry of fs.existsSync(r.dataRoot) ? fs.readdirSync(r.dataRoot, { withFileTypes: true }) : []) {
        if (!entry.isDirectory()) continue;
        for (const name of fs.readdirSync(path.join(r.dataRoot, entry.name))) {
          if (name.startsWith(copyId)) left.push(`${entry.name}/${name}`);
        }
      }
      const index = path.join(r.dataRoot, 'conversation_summaries.db');
      if (fs.existsSync(index)) {
        const db = new DatabaseSync(index, { readOnly: true });
        try {
          for (const table of ['conversation_summaries', 'conversation_parents', 'conversations_fts']) {
            if (db.prepare('SELECT count(*) AS n FROM sqlite_schema WHERE name = ?').get(table).n === 0) continue;
            const n = db.prepare(`SELECT count(*) AS n FROM ${table} WHERE conversation_id = ?`).get(copyId).n;
            if (n) left.push(`${table}:${n}`);
          }
        } finally { db.close(); }
      }
      return left;
    },
    originalFiles(id) {
      const names = provider === 'kiro' ? [`${id}.json`, `${id}.jsonl`] : [path.join('conversations', `${id}.db`)];
      return Object.fromEntries(names.map(name => [name, hash(path.join(r.dataRoot, name))]));
    },
    say(role, content, ts, metadata = {}) {
      r.store.msg.insert.run('dm-k1', role, content, new Date(ts).toISOString(),
        JSON.stringify({ ...metadata, localSessionId: r.rt.localSessionId }));
    },
    async warm() {
      await r.rt.send('warm-up');
      await until(() => r.rt.state === 'idle' && Number.isFinite(r.rt.status().context?.tokens), () => r.rt.status());
    },
    enableAuto(limit = LIMIT) {
      manager.updateConfig('k1', { ...r.cfg, autoWash: { enabled: true, by: 'tokens', limit } }, false);
    },
    disableAuto() {
      manager.updateConfig('k1', { ...r.cfg, autoWash: { enabled: false, by: 'tokens', limit: LIMIT } }, false);
    },
    ready() { return manager.readyHandoffPrewrite('k1', r.rt); },
    async wash() {
      return washSession(manager, 'k1', { timeoutMs: normalCommandTimeoutMs(8000), onProgress() {} });
    },
    head() { return fs.readFileSync(r.rt.currentOpeningHandoffFile(), 'utf8'); },
  };
  return r;
}

for (const provider of ['kiro', 'antigravity']) {
  test(`${provider}: at the line the session is copied, a second process loads the copy and writes the handoff; the wash uses it and leaves nothing behind`, async t => {
    const r = fixture(t, { provider, control: provider === 'antigravity' ? { holdHandoff: true } : {} });
    await r.warm();
    const original = r.rt.sessionId;
    const before = r.originalFiles(original);
    r.say('user', '复制之前那句', Date.now() - 1000);
    const asked = Date.now();
    r.enableAuto();
    const copyId = await until(() => r.loadedCopy(), () => r.logs);
    const copied = Date.now();
    assert.notEqual(copyId, original);
    assert.match(copyId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    let washing;
    if (provider === 'antigravity') {
      // The wash arriving while the prewrite still writes waits for it and then uses it.
      await until(() => rows(r.wire).some(item => item.kind === 'handoff-held' && item.sessionId === copyId), () => r.logs);
      r.say('user', '复制之后那句', Date.now());
      r.configure({ marker: 'FOREGROUND-MARKER' });
      assert.equal(r.ready(), false, 'the prewrite is still writing when the wash arrives');
      washing = r.wash();
      r.configure({ holdHandoff: false });
    } else {
      await until(() => r.ready(), () => ({ logs: r.logs, failures: r.failures }));
      r.say('user', '复制之后那句', Date.now());
      r.configure({ marker: 'FOREGROUND-MARKER' });
      washing = r.wash();
    }
    const result = await washing;
    assert.equal(result.status, 'done', JSON.stringify({ result, logs: r.logs }));
    const head = r.head();
    assert.ok(head.includes('PREWRITTEN-MARKER'), 'the opening handoff is the prewritten one');
    assert.ok(!head.includes('FOREGROUND-MARKER'));
    assert.ok(head.includes('上文：warm-up'), 'written inside the copy, which carried the earlier turns');
    assert.ok([asked, copied].some(at => head.includes(readChatTail.headerAfter(at))),
      'the last words say they are newer than the handoff, and from what minute');
    assert.ok(!head.includes(readChatTail.HEADER), 'not marked as reference only');
    assert.ok(head.includes('复制之后那句'), 'the last words said after the copy follow the handoff');
    assert.ok(!head.includes('复制之前那句'), 'what the copy already held is not carried twice');
    const handoffPrompts = r.prompts().filter(prompt => prompt.text.includes('存到'));
    assert.deepEqual(handoffPrompts.map(prompt => prompt.sessionId), [copyId],
      'one handoff request, sent to the copy, none in the foreground');
    assert.deepEqual(r.failures, []);
    await until(() => r.copyLeft(copyId).length === 0 && r.ledger().length === 0,
      () => ({ left: r.copyLeft(copyId), ledger: r.ledger() }));
    assert.deepEqual(r.originalFiles(original), before, 'the original session keeps every byte');
    const prewriteArgs = r.prewriteChild()?.args;
    assert.ok(prewriteArgs, 'a second process was spawned');
    assert.equal(prewriteArgs.includes(provider === 'kiro' ? '-a' : '--dangerously-skip-permissions'), false,
      'the prewrite process never gets the skip-approvals flag, even for a never window');
    assert.ok(r.children[0].args.includes(provider === 'kiro' ? '-a' : '--dangerously-skip-permissions'),
      'the window itself still does');
    if (provider === 'kiro') {
      const agents = fs.readdirSync(path.join(r.home, '.kiro', 'agents'));
      const main = r.children[0].args.at(-1);
      assert.ok(prewriteArgs.at(-1).endsWith('-handoff'), 'its own persona file');
      assert.ok(agents.includes(`${main}.json`), 'the window persona file is not overwritten or removed');
      assert.equal(agents.some(name => name.endsWith('-handoff.json')), false, 'the prewrite persona file is gone');
    }
  });
}

for (const provider of ['kiro', 'antigravity']) {
  test(`${provider}: prewrite reads the outside skill before creating the handoff`, async t => {
    const r = fixture(t, { provider });
    const skill = path.join(r.dir, 'SKILL.md');
    fs.writeFileSync(skill, 'OUTSIDE-SKILL-CONTENT');
    const request = require('./fixtures/acp-prewrite-read-requests.json')[provider];
    const call = JSON.parse(JSON.stringify(request.toolCall || request).replaceAll('{skill}', skill));
    r.configure({ extraAsks: [{ label: 'outside-skill', title: call.title, rawInput: call.rawInput, toolCall: call,
      required: true, readPath: skill }] });
    await r.warm();
    r.enableAuto();
    await until(() => r.ready() || r.failures.length, () => r.logs);
    assert.deepEqual(r.failures, [], `read denied → ${JSON.stringify(r.failures)}`);
    assert.equal(r.ready(), true);
    assert.equal(r.answers()['outside-skill'], FAKES[provider].allow);
    const result = await r.wash();
    assert.equal(result.status, 'done');
    assert.match(r.head(), /OUTSIDE-SKILL-CONTENT/);
    assert.equal(fs.existsSync(path.join(r.work, '.mousecrew', 'handoff-prewrite-failed', 'k1')), false);
  });

  for (const tool of ['other-path', 'shell']) {
    test(`${provider}: prewrite denies ${tool}, reports the last reply and retains the failure before removing the copy`, async t => {
      const ask = tool === 'other-path'
        ? { rawInput: { command: 'create', path: 'elsewhere.md', content: 'x' },
          toolCall: { name: 'write_file', rawInput: { Path: 'elsewhere.md', Content: 'x' } } }
        : { rawInput: { command: 'echo unsafe' }, toolCall: { name: 'run_command', rawInput: { CommandLine: 'echo unsafe' } } };
      const r = fixture(t, { provider, control: { extraAsks: [{ label: tool, required: true, ...ask }] } });
      await r.warm();
      r.enableAuto();
      await until(() => r.failures.length || r.ready(), () => r.logs);
      assert.equal(r.answers()[tool], FAKES[provider].deny);
      assert.equal(r.failures[0]?.reason, 'no_file');
      const directory = path.join(r.work, '.mousecrew', 'handoff-prewrite-failed', 'k1');
      const files = fs.readdirSync(directory);
      assert.equal(files.length, 1);
      const file = path.join(directory, files[0]);
      const transcript = rows(file);
      assert.equal(transcript[0].type, 'failure');
      assert.equal(transcript[0].provider, provider);
      assert.equal(transcript[0].cause.reason, 'no_file');
      assert.equal(transcript.filter(event => event.type === 'approval' && !event.allow).length, 1);
      const diagnostic = r.logs.find(message => message.startsWith('ACP 交接预写分叉诊断：'));
      assert.ok(diagnostic, r.logs.join('\n'));
      assert.match(diagnostic, new RegExp(`blocked ${tool}`));
      assert.match(diagnostic, /被拒 1 次/);
      assert.equal(diagnostic.split('\n').length, 1);
      if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      const copyId = r.loadedCopy();
      await until(() => r.copyLeft(copyId).length === 0 && r.ledger().length === 0);
      assert.ok(rows(file).some(event => event.method === 'session/request_permission'));
    });
  }
}

test('kiro: failure retention keeps the latest three forks in this window only', async t => {
  const r = fixture(t, { control: { handoffMode: 'no_file' } });
  const directory = path.join(r.work, '.mousecrew', 'handoff-prewrite-failed', 'k1');
  const other = path.join(path.dirname(directory), 'k2');
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, 'previous.jsonl'), '{"other":"window"}\n');
  let first;
  for (let round = 0; round < 4; round++) {
    await r.warm();
    r.enableAuto();
    await until(() => r.failures.length === round + 1, () => r.logs);
    const copyId = r.loadedCopy();
    await until(() => r.copyLeft(copyId).length === 0 && r.ledger().length === 0);
    const files = fs.readdirSync(directory);
    assert.equal(files.length, Math.min(round + 1, 3));
    if (round === 0) first = files[0];
    if (round === 3) assert.equal(files.includes(first), false);
    for (const file of files) assert.equal(rows(path.join(directory, file))[0].cause.reason, 'no_file');
    r.disableAuto();
    r.rt.newSession();
  }
  assert.deepEqual(rows(path.join(other, 'previous.jsonl')), [{ other: 'window' }]);
});

test('kiro: an unwritable failure destination is reported and still removes the fork copy', async t => {
  const r = fixture(t, { control: { handoffMode: 'no_file' } });
  const blocked = path.join(r.work, '.mousecrew', 'handoff-prewrite-failed');
  fs.mkdirSync(path.dirname(blocked), { recursive: true });
  fs.writeFileSync(blocked, 'not a directory');
  await r.warm();
  r.enableAuto();
  await until(() => r.failures.length, () => r.logs);
  const copyId = r.loadedCopy();
  await until(() => r.copyLeft(copyId).length === 0 && r.ledger().length === 0);
  assert.ok(r.logs.some(message => /失败记录没留成：/.test(message)), r.logs.join('\n'));
  assert.ok(r.logs.some(message => /诊断：.*未留成/.test(message)), r.logs.join('\n'));
  assert.equal(fs.readFileSync(blocked, 'utf8'), 'not a directory');
});

test('kiro: a failed companion entries product retains evidence while the ready opening handoff remains usable', async t => {
  const r = fixture(t, { compactKind: 'companion', control: { entriesHandoffMode: 'no_file' } });
  await r.warm();
  r.enableAuto();
  await until(() => r.ready(), () => r.logs);
  const directory = path.join(r.work, '.mousecrew', 'handoff-prewrite-failed', 'k1');
  const files = fs.readdirSync(directory);
  assert.equal(files.length, 1);
  assert.equal(rows(path.join(directory, files[0]))[0].cause.reason, 'no_file');
  assert.ok(r.logs.some(message => /分叉诊断：partial/.test(message)), r.logs.join('\n'));
  const copyId = r.loadedCopy();
  const result = await r.wash();
  assert.equal(result.status, 'done');
  assert.match(r.head(), /PREWRITTEN-MARKER/);
  await until(() => r.copyLeft(copyId).length === 0 && r.ledger().length === 0);
  assert.ok(rows(path.join(directory, files[0])).some(event => event.method === 'session/request_permission'));
});

test('kiro: approvals in the prewrite process allow read-only tools, the handoff file and memory_search only', async t => {
  const memory = toolName => ({ mcpToolIdentity: { serverName: 'mousecrew_memory', toolName } });
  const r = fixture(t, { control: { extraAsks: [
    { label: 'handoff-detour', rawInput: { command: 'create', path: '{handoff-detour}', content: 'x' } },
    { label: 'other-path', rawInput: { command: 'create', path: 'elsewhere.md', content: 'x' } },
    { label: 'escape', rawInput: { command: 'create', path: '{handoff-escape}', content: 'x' } },
    { label: 'str-replace', rawInput: { command: 'str_replace', path: '{handoff}', old_str: 'a', new_str: 'b' } },
    { label: 'shell', rawInput: { command: 'echo x > {handoff}' } },
    { label: 'memory-search', rawInput: { query: 'x' }, _meta: memory('memory_search') },
    { label: 'memory-add', rawInput: { text: 'x' }, _meta: memory('memory_add') },
    { label: 'mcp-create', rawInput: { command: 'create', path: '{handoff}' }, _meta: memory('memory_add') },
    { label: 'mcp-read', rawInput: { operations: [{ mode: 'Line', path: 'anywhere.md' }] }, _meta: memory('memory_add') },
    { label: 'mixed-write', rawInput: { command: 'str_replace', operations: [{ mode: 'Line', path: '{handoff}' }] } },
    ...['glob', 'grep'].map(name => ({ label: name, rawInput: { pattern: '*' },
      update: { sessionUpdate: 'tool_call', kind: 'search', _meta: { kiro: { toolName: name } } } })),
    { label: 'crew', rawInput: {}, _meta: { mcpToolIdentity: { serverName: 'mousecrew_crew', toolName: 'order_list' } } },
  ] } });
  await r.warm();
  r.enableAuto();
  await until(() => r.ready(), () => ({ logs: r.logs, failures: r.failures }));
  assert.deepEqual(r.answers(), {
    'handoff-detour': 'once-7', 'other-path': 'deny-7', escape: 'deny-7', 'str-replace': 'deny-7', shell: 'deny-7',
    'memory-search': 'once-7', 'memory-add': 'deny-7', 'mcp-create': 'deny-7', 'mcp-read': 'deny-7',
    'mixed-write': 'deny-7', glob: 'once-7', grep: 'once-7', crew: 'deny-7',
  });
  assert.equal(fs.existsSync(path.join(r.work, 'elsewhere.md')), false);
});

test('antigravity: approvals read the raw write path, so long content cannot hide it', async t => {
  const r = fixture(t, { provider: 'antigravity', control: { extraAsks: [
    { label: 'long-content', toolCall: { name: 'write_file', kind: 'edit', rawInput: { Content: 'x'.repeat(5000), Path: '{handoff}' } } },
    { label: 'other-path', toolCall: { name: 'write_file', kind: 'edit', rawInput: { Content: 'x', Path: 'elsewhere.md' } } },
    { label: 'escape', toolCall: { name: 'write_file', kind: 'edit', rawInput: { Content: 'x', Path: '{handoff-escape}' } } },
    { label: 'command', toolCall: { name: 'run_command', rawInput: { CommandLine: 'echo x > {handoff}' } } },
    { label: 'memory-add', toolCall: { name: 'mcp_mousecrew_memory_memory_add', rawInput: { text: 'x' } } },
  ] } });
  await r.warm();
  r.enableAuto();
  await until(() => r.ready(), () => ({ logs: r.logs, failures: r.failures }));
  assert.deepEqual(r.answers(), { 'long-content': 'yes', 'other-path': 'no', escape: 'no', command: 'no', 'memory-add': 'no' });
});

test('kiro: a copy that will not load fails the prewrite without opening a new session; the wash writes in the foreground', async t => {
  const r = fixture(t, { control: { loadError: true } });
  await r.warm();
  const original = r.rt.sessionId;
  const before = r.originalFiles(original);
  r.enableAuto();
  await until(() => r.failures.length, () => r.logs);
  assert.equal(r.failures[0].reason, 'prewrite_failed');
  const copyId = r.loadedCopy();
  assert.ok(copyId && copyId !== original);
  await until(() => r.copyLeft(copyId).length === 0 && r.ledger().length === 0);
  const sessions = () => fs.readdirSync(r.dataRoot).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5));
  assert.deepEqual(sessions(), [original], 'the prewrite process opened no session of its own');
  r.configure({ marker: 'FOREGROUND-MARKER' });
  const result = await r.wash();
  assert.equal(result.status, 'done');
  assert.ok(r.head().includes('FOREGROUND-MARKER'), 'the wash fell back to writing in the window');
  assert.deepEqual(r.originalFiles(original), before);
});

test('antigravity: a load of the copy answered under another session id fails the prewrite; the wash writes in the foreground', async t => {
  const r = fixture(t, { provider: 'antigravity', control: { loadAnswersAnotherSession: true } });
  await r.warm();
  const original = r.rt.sessionId;
  r.enableAuto();
  await until(() => r.failures.length || r.ready(), () => r.logs);
  assert.equal(r.failures.length, 1, 'a copy answered under another id is not taken as loaded');
  assert.equal(r.failures[0].reason, 'prewrite_failed');
  const copyId = r.loadedCopy();
  assert.ok(copyId && copyId !== original);
  await until(() => r.copyLeft(copyId).length === 0 && r.ledger().length === 0,
    () => ({ left: r.copyLeft(copyId), ledger: r.ledger() }));
  r.configure({ marker: 'FOREGROUND-MARKER', loadAnswersAnotherSession: false });
  const result = await r.wash();
  assert.equal(result.status, 'done', JSON.stringify(result));
  assert.ok(r.head().includes('FOREGROUND-MARKER'), 'the wash fell back to writing in the window');
  assert.ok(!r.head().includes('PREWRITTEN-MARKER'));
});

// Each family's way of storing a session the copy must refuse: Kiro's JSON naming the id a third
// time, Antigravity's id inside a full-text index the copy cannot rewrite (found only after the copy
// is on disk, so the half-made copy has to go too).
const SPOIL = {
  kiro(r, id) {
    const file = path.join(r.dataRoot, `${id}.json`);
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), title: `会话 ${id}` }));
  },
  antigravity(r, id) {
    const db = new DatabaseSync(path.join(r.dataRoot, 'conversations', `${id}.db`));
    try {
      db.exec('CREATE VIRTUAL TABLE notes USING fts5(body)');
      db.prepare('INSERT INTO notes VALUES (?)').run(`提到 ${id}`);
    } finally { db.close(); }
  },
};
const sessionEntries = r => {
  const directory = r.cfg.acp.provider === 'kiro' ? r.dataRoot : path.join(r.dataRoot, 'conversations');
  return fs.readdirSync(directory).sort();
};

for (const provider of ['kiro', 'antigravity']) {
  test(`${provider}: a session the copy cannot read fails the prewrite before any process; no copy or ledger entry stays and the wash writes in the foreground`, async t => {
    const r = fixture(t, { provider });
    await r.warm();
    const original = r.rt.sessionId;
    SPOIL[provider](r, original);
    const before = r.originalFiles(original);
    r.enableAuto();
    await until(() => r.failures.length, () => r.logs);
    assert.equal(r.failures[0].reason, 'prewrite_prepare_failed');
    assert.equal(r.children.length, 1, 'no prewrite process was started');
    assert.deepEqual(r.ledger(), []);
    assert.deepEqual(sessionEntries(r).filter(name => !name.startsWith(original)), [], 'no copy is left');
    assert.deepEqual(r.originalFiles(original), before, 'the original session keeps every byte');
    r.configure({ marker: 'FOREGROUND-MARKER' });
    const result = await r.wash();
    assert.equal(result.status, 'done', JSON.stringify({ result, logs: r.logs }));
    assert.ok(r.head().includes('FOREGROUND-MARKER'), 'the wash fell back to writing in the window');
  });
}

test('kiro: a prewrite process that cannot be spawned removes its copy, ledger entry and persona file at once; that persona carries no workspace Hook', async t => {
  const r = fixture(t);
  fs.mkdirSync(path.join(r.work, '.agents'));
  fs.writeFileSync(path.join(r.work, '.agents', 'hooks.json'), JSON.stringify({ hooks: {
    PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'exit 0' }] }] } }));
  await r.rt.send('warm-up');
  await until(() => r.rt.state === 'idle' && r.prompts().length === 1 && r.rt.status().sessionId, () => r.rt.status());
  const original = r.rt.sessionId;
  const before = r.originalFiles(original);
  const agents = path.join(r.home, '.kiro', 'agents');
  const personas = () => fs.readdirSync(agents).filter(name => name.endsWith('-handoff.json'));
  const failures = [];
  let atSpawn = null;
  const prewrite = new AcpHandoffPrewrite(r.cfg, { dataDir: r.dir, onFailure: failure => failures.push(failure),
    spawn: () => {
      atSpawn = { personas: personas(), ledger: r.ledger(), sessions: sessionEntries(r),
        read: name => JSON.parse(fs.readFileSync(path.join(agents, name), 'utf8')) };
      atSpawn.persona = atSpawn.personas.length === 1 ? atSpawn.read(atSpawn.personas[0]) : null;
      throw Object.assign(new Error('fixture spawn failed'), { code: 'ENOENT' });
    } });
  t.after(() => prewrite.destroy());
  assert.equal(prewrite.start(r.rt), true);
  assert.equal(atSpawn.personas.length, 1, 'the persona file existed when the spawn was tried');
  if (process.platform !== 'win32') {
    assert.ok(atSpawn.read(`${r.children[0].args.at(-1)}.json`).hooks?.preToolUse, 'the window itself runs the workspace Hook');
  }
  assert.equal(Object.hasOwn(atSpawn.persona, 'hooks'), false, 'the prewrite persona runs no workspace Hook');
  assert.equal(atSpawn.ledger.length, 1, 'so did the ledger entry');
  assert.equal(atSpawn.sessions.length, 4, 'and the copy beside the original');
  assert.equal(failures[0]?.reason, 'prewrite_failed');
  assert.deepEqual(personas(), []);
  assert.deepEqual(r.ledger(), []);
  assert.deepEqual(sessionEntries(r), [`${original}.json`, `${original}.jsonl`]);
  assert.deepEqual(r.originalFiles(original), before);
  assert.equal(await prewrite.take(r.rt), null, 'the wash gets nothing and writes in the foreground');
});

test('kiro: a prewrite process that never writes the handoff fails to the foreground and its copy goes once it exits', async t => {
  const r = fixture(t, { control: { handoffMode: 'no_file' } });
  await r.warm();
  const original = r.rt.sessionId;
  const before = r.originalFiles(original);
  r.enableAuto();
  await until(() => r.failures.length, () => r.logs);
  assert.equal(r.failures[0].reason, 'no_file');
  const copyId = r.loadedCopy();
  assert.ok(copyId && copyId !== original);
  await until(() => r.copyLeft(copyId).length === 0 && r.ledger().length === 0,
    () => ({ left: r.copyLeft(copyId), ledger: r.ledger() }));
  r.configure({ handoffMode: 'write', marker: 'FOREGROUND-MARKER' });
  const result = await r.wash();
  assert.equal(result.status, 'done', JSON.stringify(result));
  assert.ok(r.head().includes('FOREGROUND-MARKER'), 'the wash fell back to writing in the window');
  assert.deepEqual(r.originalFiles(original), before);
});

test('kiro: the window chatting on while the prewrite writes does not reach the copy; the wash still uses the prewrite', async t => {
  const r = fixture(t, { control: { holdHandoff: true } });
  await r.warm();
  const original = r.rt.sessionId;
  r.enableAuto();
  await until(() => r.prompts().some(prompt => prompt.text.includes('存到')), () => r.logs);
  const copyId = r.loadedCopy();
  await r.rt.send('复制以后那轮');
  await until(() => r.rt.state === 'idle'
    && fs.readFileSync(path.join(r.dataRoot, `${original}.jsonl`), 'utf8').includes('复制以后那轮'), () => r.rt.status());
  r.say('user', '复制以后那轮', Date.now());
  r.configure({ holdHandoff: false });
  await until(() => r.ready(), () => ({ logs: r.logs, failures: r.failures }));
  r.configure({ marker: 'FOREGROUND-MARKER' });
  const result = await r.wash();
  assert.equal(result.status, 'done', JSON.stringify(result));
  const head = r.head();
  assert.ok(head.includes('PREWRITTEN-MARKER'), 'the prewritten handoff is used');
  assert.match(head, /^上文：warm-up$/m, 'the copy holds only what was said before it was made');
  assert.ok(head.includes('复制以后那轮'), 'the turn said after the copy follows the handoff as last words');
  assert.deepEqual(r.failures, []);
  await until(() => r.copyLeft(copyId).length === 0 && r.ledger().length === 0,
    () => ({ left: r.copyLeft(copyId), ledger: r.ledger() }));
});

test('kiro: more said after the copy than a wash carries drops the prewrite; the wash writes in the foreground with the newest words', async t => {
  const r = fixture(t);
  await r.warm();
  r.enableAuto();
  await until(() => r.ready(), () => ({ logs: r.logs, failures: r.failures }));
  const copyId = r.loadedCopy();
  const tail = '复制以后最后那几个字';
  r.say('user', `${'长'.repeat(readChatTail.DEFAULT_KEEP_RECENT_TOKENS * 4)}${tail}`, Date.now());
  r.configure({ marker: 'FOREGROUND-MARKER' });
  const result = await r.wash();
  assert.equal(result.status, 'done', JSON.stringify(result));
  const head = r.head();
  assert.ok(head.includes('FOREGROUND-MARKER'), 'the stale prewrite is not used; the window writes the handoff');
  assert.ok(!head.includes('PREWRITTEN-MARKER'));
  assert.ok(r.logs.some(message => /交接预写已作废：预写之后的原话和工具活一共超过/.test(message)), r.logs.join('\n'));
  assert.ok(head.includes(tail), 'the newest words still follow the handoff');
  await until(() => r.copyLeft(copyId).length === 0 && r.ledger().length === 0,
    () => ({ left: r.copyLeft(copyId), ledger: r.ledger() }));
});

test('kiro: a short reply after the copy with a long tool result drops the prewrite; the window writes the handoff and carries only the talk', async t => {
  const r = fixture(t);
  await r.warm();
  r.enableAuto();
  await until(() => r.ready(), () => ({ logs: r.logs, failures: r.failures }));
  const copyId = r.loadedCopy();
  r.say('user', '复制以后只说了一句', Date.now());
  const tool = { type: 'tool', id: 'tool-1', name: 'shell', input: { command: 'cat big.log' },
    output: '出'.repeat(readChatTail.DEFAULT_KEEP_RECENT_TOKENS * 4), status: 'done' };
  r.say('assistant', '看完了', Date.now(), { turn: { items: [tool] } });
  r.configure({ marker: 'FOREGROUND-MARKER' });
  const result = await r.wash();
  assert.equal(result.status, 'done', JSON.stringify(result));
  const head = r.head();
  assert.ok(head.includes('FOREGROUND-MARKER'), 'the tool work after the copy makes the prewrite stale; the window writes the handoff');
  assert.ok(!head.includes('PREWRITTEN-MARKER'));
  assert.ok(r.logs.some(message => /交接预写已作废：预写之后的原话和工具活一共超过/.test(message)), r.logs.join('\n'));
  assert.ok(head.includes('复制以后只说了一句') && head.includes('看完了'), 'the talk still follows the handoff');
  assert.ok(!head.includes('出出出'), 'the tool result is not carried');
  assert.ok(head.includes(readChatTail.HEADER), 'a handoff written on the spot: the stretch is reference only');
  await until(() => r.copyLeft(copyId).length === 0 && r.ledger().length === 0,
    () => ({ left: r.copyLeft(copyId), ledger: r.ledger() }));
});

test('kiro: a chat store that cannot be read at the wash drops the prewrite; the window writes the handoff', async t => {
  const r = fixture(t);
  await r.warm();
  r.enableAuto();
  await until(() => r.ready(), () => ({ logs: r.logs, failures: r.failures }));
  const copyId = r.loadedCopy();
  r.say('user', '复制以后说的这句只在聊天库里', Date.now());
  r.configure({ marker: 'FOREGROUND-MARKER' });
  r.store.db.exec('ALTER TABLE messages RENAME TO messages_unreadable');
  let result;
  try {
    result = await r.wash();
  } finally {
    r.store.db.exec('ALTER TABLE messages_unreadable RENAME TO messages');
  }
  assert.equal(result.status, 'done', JSON.stringify(result));
  const head = r.head();
  assert.ok(head.includes('FOREGROUND-MARKER'), 'what was said after the copy cannot be read, so the prewrite is not used');
  assert.ok(!head.includes('PREWRITTEN-MARKER'));
  assert.ok(r.logs.some(message => /交接预写已作废：原话起点不可用/.test(message)), r.logs.join('\n'));
  await until(() => r.copyLeft(copyId).length === 0 && r.ledger().length === 0,
    () => ({ left: r.copyLeft(copyId), ledger: r.ledger() }));
});

test('kiro: the handoff in use while the prewrite process is still running keeps the copy until it exits; a companion window gets its entries from the copy too', async t => {
  const r = fixture(t, { compactKind: 'companion' });
  await r.warm();
  r.configure({ lingerAfterInput: true });
  r.enableAuto();
  await until(() => r.ready(), () => ({ logs: r.logs, failures: r.failures }));
  const copyId = r.loadedCopy();
  const prewrite = r.prewriteChild();
  assert.equal(prewrite.child.exitCode, null, 'the prewrite process has not exited yet');
  const result = await r.wash();
  assert.equal(result.status, 'done', JSON.stringify(result));
  assert.ok(r.head().includes('PREWRITTEN-MARKER'));
  assert.ok(r.logs.some(message => /交接预写已用上/.test(message)), r.logs.join('\n'));
  const requests = r.prompts().filter(prompt => prompt.text.includes('存到'));
  assert.deepEqual(requests.map(prompt => prompt.sessionId), [copyId, copyId],
    'the opening and then the memory entries, both asked of the copy, none in the foreground');
  assert.doesNotMatch(requests[0].text, /mousecrew-memory-entries/);
  assert.match(requests[1].text, /mousecrew-memory-entries/);
  const entries = path.join(washDirectories(r.work, 'k1').handoff, 'entries');
  const kept = fs.readdirSync(entries);
  assert.equal(kept.length, 1, 'the entries the copy wrote are kept for the next session');
  assert.ok(fs.readFileSync(path.join(entries, kept[0]), 'utf8').includes('PREWRITTEN-MARKER'));
  assert.notDeepEqual(r.copyLeft(copyId), [], 'the copy stays while its process runs');
  assert.deepEqual(r.ledger(), [`${copyId}.json`], 'and so does its ledger entry');
  const closed = once(prewrite.child, 'close');
  prewrite.child.kill('SIGTERM');
  await closed;
  await until(() => r.copyLeft(copyId).length === 0 && r.ledger().length === 0,
    () => ({ left: r.copyLeft(copyId), ledger: r.ledger() }));
});

test('kiro: rebuilding the prewrite while the previous prewrite process still runs keeps its copy until it exits', async t => {
  const r = fixture(t, { control: { handoffMode: 'timeout' } });
  await r.warm();
  r.enableAuto();
  await until(() => r.prompts().some(prompt => prompt.text.includes('存到')), () => r.logs);
  const copyId = r.loadedCopy();
  const prewrite = r.prewriteChild();
  const closed = once(prewrite.child, 'close');
  r.disableAuto();
  r.enableAuto();
  assert.notDeepEqual(r.copyLeft(copyId), [], 'the new prewrite does not sweep a copy whose process is still running');
  await closed;
  await until(() => r.copyLeft(copyId).length === 0 && r.ledger().length === 0,
    () => ({ left: r.copyLeft(copyId), ledger: r.ledger() }));
});

test('kiro: a copy left from last time is swept from the App ledger; ledgers it did not write are ignored', async t => {
  const r = fixture(t);
  await r.warm();
  const original = r.rt.sessionId;
  const before = r.originalFiles(original);
  const leftover = crypto.randomUUID();
  for (const suffix of ['.json', '.jsonl', '.lock']) fs.writeFileSync(path.join(r.dataRoot, `${leftover}${suffix}`), 'old copy');
  const ledger = path.join(r.dir, 'handoff-prewrite-copies', 'k1');
  fs.mkdirSync(ledger, { recursive: true });
  fs.writeFileSync(path.join(ledger, `${leftover}.json`), JSON.stringify({ provider: 'kiro', root: r.dataRoot, copyId: leftover }));
  fs.writeFileSync(path.join(ledger, 'not-a-copy.json'), JSON.stringify({ provider: 'kiro', root: r.dataRoot, copyId: 'not-a-copy' }));
  const garbled = crypto.randomUUID();
  fs.writeFileSync(path.join(r.dataRoot, `${garbled}.json`), 'old copy');
  fs.writeFileSync(path.join(ledger, `${garbled}.json`), '{"provider": "kiro", "root"');
  const misnamed = crypto.randomUUID();
  fs.writeFileSync(path.join(ledger, `${misnamed}.json`), JSON.stringify({ provider: 'kiro', root: r.dataRoot, copyId: original }));
  const forged = path.join(r.work, '.mousecrew', 'handoff-prewrite-copies', 'k1');
  fs.mkdirSync(forged, { recursive: true });
  fs.writeFileSync(path.join(forged, `${original}.json`), JSON.stringify({ provider: 'kiro', root: r.dataRoot, copyId: original }));
  r.configure({ handoffMode: 'timeout' });
  r.enableAuto();
  assert.deepEqual(r.copyLeft(leftover), [], 'the copy booked last time is removed when the prewrite is built');
  assert.deepEqual(r.ledger().filter(name => name !== `${r.loadedCopy()}.json`).sort(),
    ['not-a-copy.json', `${garbled}.json`, `${misnamed}.json`].sort(),
    'a ledger name that is not a copy id, an entry that does not parse, and one naming another id are left alone');
  assert.deepEqual(r.copyLeft(garbled), [`${garbled}.json`], 'what an unreadable entry points at is not removed');
  assert.deepEqual(sessionEntries(r).filter(name => name.startsWith(original)), [`${original}.json`, `${original}.jsonl`],
    'an entry whose id is not its own name does not remove the session it names');
  for (const id of [garbled, misnamed]) {
    assert.ok(r.logs.some(message => message.includes(`账本有一笔认不出：${id}`)), r.logs.join('\n'));
  }
  assert.deepEqual(r.originalFiles(original), before, 'neither an entry naming the original nor a ledger in the workspace has a say');
});

test('kiro: a copy that cannot be removed stays booked and goes when the prewrite is next built', {
  skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'a read-only directory does not stop removal here',
}, async t => {
  const r = fixture(t, { control: { handoffMode: 'timeout' } });
  await r.warm();
  r.enableAuto();
  await until(() => r.prompts().some(prompt => prompt.text.includes('存到')), () => r.logs);
  const copyId = r.loadedCopy();
  const prewrite = r.prewriteChild();
  const closed = once(prewrite.child, 'close');
  fs.chmodSync(r.dataRoot, 0o500);
  t.after(() => fs.chmodSync(r.dataRoot, 0o700));
  r.disableAuto();
  await closed;
  await until(() => r.logs.some(message => /交接预写副本没删掉/.test(message)), () => r.logs);
  assert.notDeepEqual(r.copyLeft(copyId), [], 'the copy could not be removed');
  assert.deepEqual(r.ledger(), [`${copyId}.json`], 'so it stays booked');
  fs.chmodSync(r.dataRoot, 0o700);
  r.enableAuto();
  assert.deepEqual(r.copyLeft(copyId), [], 'the next prewrite built removes it');
  assert.equal(r.ledger().includes(`${copyId}.json`), false);
});

test('kiro: the backend shutting down, or the session changing, while the prewrite writes removes the copy once the process is gone', async t => {
  for (const change of ['shutdown', 'new session']) {
    await t.test(change, async t => {
      const r = fixture(t, { control: { handoffMode: 'timeout' } });
      await r.warm();
      const original = r.rt.sessionId;
      const before = r.originalFiles(original);
      r.enableAuto();
      await until(() => r.prompts().some(prompt => prompt.text.includes('存到')), () => r.logs);
      const copyId = r.loadedCopy();
      const prewrite = r.prewriteChild();
      const closed = once(prewrite.child, 'close');
      if (change === 'shutdown') r.manager.destroyAll();
      else r.rt.newSession();
      await closed;
      await until(() => r.copyLeft(copyId).length === 0 && r.ledger().length === 0,
        () => ({ left: r.copyLeft(copyId), ledger: r.ledger() }));
      if (change === 'new session') assert.ok(r.logs.some(message => /交接预写已作废：会话已变/.test(message)), r.logs.join('\n'));
      assert.deepEqual(r.originalFiles(original), before);
    });
  }
});

test('kiro: a wash arriving while the prewrite still writes waits for it; a stall fails it to the foreground and removes the copy', async t => {
  const r = fixture(t, { control: { handoffMode: 'timeout' } });
  await r.warm();
  const timers = [];
  const failures = [];
  const prewrite = new AcpHandoffPrewrite(r.cfg, { dataDir: r.dir, spawn: r.spawn, stallMs: 1000, timeoutMs: 5000,
    setTimeout: (fn, ms) => { const timer = { fn, ms, cleared: false }; timers.push(timer); return timer; },
    clearTimeout: timer => { if (timer) timer.cleared = true; },
    onFailure: failure => failures.push(failure) });
  t.after(() => prewrite.destroy());
  assert.equal(prewrite.start(r.rt), true);
  await until(() => r.prompts().some(prompt => prompt.text.includes('存到')));
  const copyId = r.loadedCopy();
  let taken = 'pending';
  const taking = prewrite.take(r.rt).then(value => { taken = value; });
  await delay(50);
  assert.equal(taken, 'pending', 'the wash waits for the prewrite');
  const stall = timers.filter(timer => !timer.cleared && timer.ms <= 1000).at(-1);
  stall.fn();
  await taking;
  assert.equal(taken, null, 'a stalled prewrite gives the wash nothing, so it writes in the foreground');
  assert.equal(failures[0].reason, 'prewrite_stalled');
  await until(() => r.copyLeft(copyId).length === 0 && r.ledger().length === 0,
    () => ({ left: r.copyLeft(copyId), ledger: r.ledger() }));
});
