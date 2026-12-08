const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { createFakeProcess } = require('./fixtures/pi-fixture');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent } = require('../src/config');
const { createTodoMcpRouter } = require('../src/routes/todo-mcp');

const TOKEN = 'todo-mcp-test-token';

function fakeProcess() {
  return createFakeProcess({ input: 'json' });
}

function localConfig(workDir, id = 'window-a') {
  return normalizeAgent({
    id, transport: 'local', runner: 'claude', workDir,
    localMcp: false, kimiCu: false,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  });
}

async function listen(t, app) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    if (server.closeAllConnections) server.closeAllConnections();
    server.close(resolve);
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function clientFor(t, base, agent = 'window-a') {
  const client = new Client({ name: 'todo-mcp-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp/todo`), {
    requestInit: {
      headers: { Authorization: `Bearer ${TOKEN}`, 'X-Mousecrew-Agent': agent },
    },
  });
  await client.connect(transport);
  t.after(() => client.close());
  return client;
}

function requireToken(req, res, next) {
  if (req.get('Authorization') !== `Bearer ${TOKEN}`) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  return next();
}

test('todo_list reads, clears, and atomically replaces one session list', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-todo-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const manager = new AgentManager([localConfig(dir)], { dataDir: dir });
  t.after(() => manager.destroyAll());
  const runtime = manager.runtime('window-a');
  runtime.ensureLocalSession();

  const app = express();
  app.use(express.json());
  app.use(createTodoMcpRouter({ manager, requireToken }));
  const base = await listen(t, app);
  const client = await clientFor(t, base);

  const [tool] = (await client.listTools()).tools;
  assert.equal(tool.name, 'todo_list');
  assert.match(tool.description, /replace the full list/);
  assert.doesNotMatch(tool.description, /plan file/);
  assert.deepEqual(tool.inputSchema.properties.todos.items.properties.status.enum, [
    'pending', 'in_progress', 'done',
  ]);

  assert.equal((await client.callTool({ name: 'todo_list', arguments: {} })).content[0].text, 'Todo list:\nUpdated: null');
  const items = [
    { title: 'Read owner', status: 'done' },
    { title: 'Implement state', status: 'in_progress' },
    { title: 'Run tests', status: 'pending' },
  ];
  const replaced = await client.callTool({ name: 'todo_list', arguments: { todos: items } });
  assert.equal(replaced.isError, undefined);
  assert.equal(replaced.structuredContent, undefined);
  assert.equal(replaced.content[0].text, [
    'Todo list:',
    '  [done] Read owner',
    '  [in_progress] Implement state',
    '  [pending] Run tests',
    `Updated: ${runtime.readTodo().updatedAt}`,
  ].join('\n'));
  assert.deepEqual(runtime.readTodo().items, items);

  const before = runtime.readTodo();
  for (const todos of [
    [
      { title: 'One', status: 'in_progress' },
      { title: 'Two', status: 'in_progress' },
    ],
    [{ title: '   ', status: 'pending' }],
  ]) {
    const invalid = await client.callTool({ name: 'todo_list', arguments: { todos } });
    assert.equal(invalid.isError, true);
    assert.deepEqual(runtime.readTodo(), before);
  }

  const cleared = await client.callTool({ name: 'todo_list', arguments: { todos: [] } });
  assert.equal(cleared.content[0].text, `Todo list:\nUpdated: ${runtime.readTodo().updatedAt}`);
  assert.deepEqual(runtime.readTodo().items, []);

  const unknown = await client.callTool({ name: 'other_tool', arguments: {} });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /Unknown todo tool/);
});

const CARRIED = '上一窗留下的，先核：';

test('todo state survives App reopen and a new session takes only the unfinished items, marked to recheck', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-todo-session-'));
  const cfg = localConfig(dir);
  const first = new AgentRuntime(cfg, { dataDir: dir });
  const originalSession = first.ensureLocalSession();
  const original = [
    { title: 'Persist me', status: 'in_progress' },
    { title: 'Finished', status: 'done' },
    { title: 'Later', status: 'pending' },
  ];
  first.replaceTodo(original);
  const originalUpdatedAt = first.readTodo().updatedAt;
  first.destroy();

  const reopened = new AgentRuntime(cfg, { dataDir: dir });
  assert.equal(reopened.localSessionId, originalSession);
  assert.deepEqual(reopened.readTodo().items, original);
  const events = [];
  reopened.on('todo', (event) => events.push(event));
  reopened.newSession();
  const carriedSession = reopened.localSessionId;
  const carried = [
    { title: `${CARRIED}Persist me`, status: 'pending' },
    { title: `${CARRIED}Later`, status: 'pending' },
  ];
  assert.deepEqual(reopened.readTodo().items, carried);
  assert.deepEqual(events.at(-1), {
    agent: 'window-a', sessionId: carriedSession, items: carried, updatedAt: originalUpdatedAt,
    turnsSinceUpdate: 0, reminded: false,
  });
  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'session_window-a.json'), 'utf8'));
  assert.deepEqual(persisted.todoSessions[carriedSession].items, carried);

  reopened.newSession();
  assert.deepEqual(reopened.readTodo().items, carried, 'carried twice, marked once');
  reopened.replaceTodo([{ title: 'All wrapped', status: 'done' }]);
  reopened.newSession();
  assert.deepEqual(reopened.readTodo().items, [], 'nothing unfinished, nothing carried');

  assert.equal(reopened.switchSession(originalSession).ok, true);
  assert.deepEqual(reopened.readTodo().items, original, 'switching back shows that session its own list');
  assert.equal(reopened.switchSession(carriedSession).ok, true);
  assert.deepEqual(reopened.readTodo().items, carried);
  reopened.destroy();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a wash switch into the fresh handoff session carries the list; picking a session from the list does not', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-todo-wash-'));
  const runtime = new AgentRuntime(localConfig(dir), { dataDir: dir });
  const left = runtime.ensureLocalSession();
  runtime.replaceTodo([{ title: 'Keep going', status: 'in_progress' }]);
  const fresh = (sessionId) => {
    assert.equal(runtime.adoptSession(sessionId, null, 'claude'), true);
    return runtime.listSessions().sessions.find((entry) => entry.sessionId === sessionId).localSessionId;
  };

  const picked = fresh('picked-from-list');
  assert.equal(runtime.switchSession(picked).ok, true);
  assert.deepEqual(runtime.readTodo().items, []);
  assert.equal(runtime.switchSession(left).ok, true);

  const washed = fresh('washed-handoff');
  assert.equal(runtime.switchSession(washed, 'wash').ok, true);
  assert.deepEqual(runtime.readTodo().items, [{ title: `${CARRIED}Keep going`, status: 'pending' }]);
  assert.equal(runtime.switchSession(left).ok, true);
  assert.deepEqual(runtime.readTodo().items, [{ title: 'Keep going', status: 'in_progress' }]);
  assert.equal(runtime.switchSession(washed, 'wash').ok, true);
  assert.deepEqual(runtime.readTodo().items, [{ title: `${CARRIED}Keep going`, status: 'pending' }],
    'a session that already has a list keeps it');
  runtime.destroy();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a loaded legacy CLI session gains a stable local owner on first todo use', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-todo-legacy-'));
  const sessionFile = path.join(dir, 'session_window-a.json');
  fs.writeFileSync(sessionFile, JSON.stringify({
    sessionId: 'legacy-cli-session',
    sessions: [{
      sessionId: 'legacy-cli-session', title: 'Legacy', runner: 'claude',
      startedAt: '2026-09-01T00:00:00.000Z', lastActiveAt: '2026-09-01T00:00:00.000Z',
    }],
  }));
  const runtime = new AgentRuntime(localConfig(dir), { dataDir: dir });
  assert.equal(runtime.localSessionId, null);
  runtime.replaceTodo([{ title: 'Owned after migration', status: 'in_progress' }]);
  assert.match(runtime.localSessionId, /^[0-9a-f-]{36}$/);
  const persisted = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
  assert.equal(persisted.localSessionId, runtime.localSessionId);
  assert.equal(persisted.sessions[0].localSessionId, runtime.localSessionId);
  await runtime._sessionLedger.flush();
  const stored = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
  assert.deepEqual(stored.todoSessions[runtime.localSessionId].items, [
    { title: 'Owned after migration', status: 'in_progress' },
  ]);
  await runtime.destroy();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ten completed turns remind before the next non-meeting message without consuming meetings', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-todo-reminder-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const processes = [];
  let tick = 0;
  const runtime = new AgentRuntime(localConfig(dir), {
    dataDir: dir,
    now: () => new Date(Date.UTC(2026, 8, 28, 0, 0, tick++)),
    spawn: () => {
      const proc = fakeProcess();
      processes.push(proc);
      return proc;
    },
  });
  t.after(() => runtime.destroy());
  runtime.start();
  const proc = processes[0];
  const initial = runtime.send('initial turn', { source: 'dm' });
  proc.say({ type: 'system', subtype: 'init', session_id: 'cli-session' });
  proc.say({ type: 'assistant', message: { content: [{ type: 'text', text: 'ready' }] } });
  proc.say({ type: 'result', result: 'ready', session_id: 'cli-session' });
  await initial;
  await new Promise((resolve) => setImmediate(resolve));
  runtime.replaceTodo([{ title: 'todo-probe-9K', status: 'in_progress' }]);
  const todoEvents = [];
  runtime.on('todo', (event) => todoEvents.push(event));

  async function completeTurn(message, source = 'dm') {
    const before = proc.written.length;
    const work = runtime.send(message, { source });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(proc.written.length, before + 1);
    const delivered = proc.written.at(-1).message.content;
    proc.say({ type: 'result', result: 'ok', session_id: 'cli-session' });
    await work;
    return delivered;
  }

  for (let turn = 1; turn <= 10; turn++) {
    assert.equal(await completeTurn(`ordinary ${turn}`), `ordinary ${turn}`);
  }
  assert.equal(runtime.readTodo().turnsSinceUpdate, 10);

  assert.equal(await completeTurn('fixed meeting format', 'meeting:request-1'), 'fixed meeting format');
  assert.equal(todoEvents.filter((event) => event.reminded).length, 0);

  const firstReminder = await completeTurn('next direct message');
  assert.match(firstReminder, /The TodoList tool has not been updated recently/);
  assert.match(firstReminder, /status area/);
  assert.match(firstReminder, /\[in_progress\] todo-probe-9K/);
  assert.doesNotMatch(firstReminder, /NEVER/);
  assert.match(firstReminder, /next direct message$/);
  assert.deepEqual(todoEvents.filter((event) => event.reminded).map((event) => (
    event.turnsSinceUpdate
  )), [11]);

  for (let turn = 1; turn <= 9; turn++) {
    assert.equal(await completeTurn(`after reminder ${turn}`), `after reminder ${turn}`);
  }
  const secondReminder = await completeTurn('second reminder boundary');
  assert.match(secondReminder, /The TodoList tool has not been updated recently/);
  assert.equal(todoEvents.filter((event) => event.reminded).length, 2);
});

for (const rewritten of [false, true]) {
  test(`after reopen, the first non-meeting turn of a session that inherited a list ${rewritten ? 'is not reminded once the list was rewritten' : 'carries the reminder once'}`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-todo-carried-reminder-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const cfg = localConfig(dir);
    const beforeManager = new AgentManager([cfg], { dataDir: dir });
    const before = beforeManager.runtime('window-a');
    before.ensureLocalSession();
    before.replaceTodo([{ title: 'todo-carry-probe-7Q', status: 'in_progress' }]);
    before.newSession();
    await beforeManager.destroyAll();

    const processes = [];
    const manager = new AgentManager([cfg], {
      dataDir: dir,
      spawn: () => {
        const proc = fakeProcess();
        processes.push(proc);
        return proc;
      },
    });
    const runtime = manager.runtime('window-a');
    t.after(() => manager.destroyAll());
    if (rewritten) runtime.replaceTodo([{ title: 'rewritten after checking', status: 'in_progress' }]);
    runtime.start();
    const proc = processes[0];
    async function turn(message, opts = {}) {
      const sent = proc.written.length;
      const work = runtime.send(message, { source: 'dm', ...opts });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(proc.written.length, sent + 1);
      const delivered = proc.written.at(-1).message.content;
      proc.say({ type: 'system', subtype: 'init', session_id: 'cli-carried' });
      proc.say({ type: 'result', result: 'ok', session_id: 'cli-carried' });
      await work;
      return delivered;
    }

    assert.equal(await turn('fixed meeting format', { source: 'meeting:request-1' }), 'fixed meeting format');
    assert.equal(await turn('verbatim message', { verbatim: true }), 'verbatim message');
    const first = await turn('first direct message');
    if (rewritten) {
      assert.equal(first, 'first direct message');
      return;
    }
    assert.equal(first, 'first direct message\n\n【App 的提醒，不是她说的话】上一窗留下的待办，先核：\n  [pending] 上一窗留下的，先核：todo-carry-probe-7Q');
    assert.equal(await turn('second direct message'), 'second direct message');
  });
}
