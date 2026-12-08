const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { deliverToTargets } = require('../src/lib/group-recipients');
const { createTurnRecipients } = require('../src/lib/turn-recipients');
const { appRoster, resolveRecipients } = require('../src/lib/roster-row');
const { createRosterRouter } = require('../src/routes/roster');
const { createGroupRouter } = require('../src/routes/group');
const { buildIdentity } = require('../src/lib/identity');
const emptyIdentity = buildIdentity([]);

function tempAttachments(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'group-recipients-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ── the shared delivery rule ──────────────────────────────────────────────

test('deliverToTargets: a non-empty string array decides, minus the sender', () => {
  assert.deepEqual(deliverToTargets(['a', 'b'], 'me'), { ids: ['a', 'b'] });
  assert.deepEqual(deliverToTargets(['me', 'b'], 'me'), { ids: ['b'] },
    'picking yourself is accepted and dropped at delivery');
});

test('deliverToTargets: anything else hands the message back to mention parsing', () => {
  for (const to of [null, undefined, 'x', 7, {}, []]) {
    assert.equal(deliverToTargets(to, 'me'), null);
  }
});

test("deliverToTargets: picking only yourself still decides — it means 'nobody else'", () => {
  assert.deepEqual(deliverToTargets(['me'], 'me'), { ids: [] },
    'explicit pick of self = explicit empty delivery, never a fallback to the text');
  assert.deepEqual(deliverToTargets(['me', 7], 'me'), { ids: [] },
    'a malformed entry is filtered, not a reason to mention-parse');
});

// ── per-turn selection (the life-and-death table) ─────────────────────────

test('a turn stores, replaces, then hands its pick to exactly one reply', () => {
  const turnRecipients = createTurnRecipients();
  turnRecipients.open('t1');
  assert.equal(turnRecipients.select('t1', ['w-a']), true);
  assert.equal(turnRecipients.select('t1', ['w-b', 'w-c']), true, 're-pick replaces wholesale');
  assert.deepEqual(turnRecipients.take('t1'), ['w-b', 'w-c']);
  assert.equal(turnRecipients.active('t1'), false, 'closed after the reply posted');
  assert.equal(turnRecipients.select('t1', ['x']), false, 'a late tool call finds no turn');
});

test('an un-picked turn posts nothing and a dropped turn forgets its pick', () => {
  const turnRecipients = createTurnRecipients();
  turnRecipients.open('t2');
  assert.equal(turnRecipients.take('t2'), null, 'never selected -> no to');
  turnRecipients.open('t3');
  turnRecipients.select('t3', ['w-a']);
  turnRecipients.clear('t3');
  assert.equal(turnRecipients.take('t3'), null, 'cleared turn delivers nothing');
});

test('a queued next turn cannot see or overwrite the running pick', () => {
  const turnRecipients = createTurnRecipients();
  turnRecipients.open('running');
  turnRecipients.select('running', ['w-a']);
  turnRecipients.open('next');
  assert.equal(turnRecipients.take('next'), null, 'the queued turn starts empty');
  assert.deepEqual(turnRecipients.take('running'), ['w-a'], "the running pick is intact");
});

// ── the App group roster ──────────────────────────────────────────────────

function windows() {
  return [
    { id: 'w-main', transport: 'local', displayName: '梅',
      workspaceIdentity: { id: 'mouse-a' } },
    { id: 'w-side', transport: 'local', displayName: '梅 · 线',
      workspaceIdentity: { id: 'mouse-a' },
      side: { parent: 'w-main', parentThread: '线', collected: false } },
    { id: 'w-collected', transport: 'local', displayName: '收起',
      workspaceIdentity: { id: 'mouse-a' },
      side: { parent: 'w-main', parentThread: '收起的线', collected: true } },
    { id: 'w-orphan-side', transport: 'local', displayName: '孤儿副窗',
      workspaceIdentity: { id: 'mouse-b' },
      side: { parent: 'w-gone', parentThread: '旧线', collected: false } },
    { id: 'w-terminal', transport: 'terminal', displayName: 'Companion' },
    { id: 'w-remote', transport: 'remote', displayName: 'Far', workspaceIdentity: { id: 'mouse-c' } },
    { id: 'w-plain', transport: 'local', displayName: '通用', workspace: 'mouse-d' },
  ];
}

test('appRoster lists every window — local, remote, terminal, collected — as its window id', () => {
  const roster = appRoster(windows());
  assert.equal(roster.length, 7);
  assert.deepEqual(roster[0], {
    id: 'w-main', name: '梅', kind: 'main', thread: null, collected: false,
    mouse: 'mouse-a', window: 'w-main',
    mouseName: 'mouse-a', mouseAliases: [],
  });
  assert.deepEqual(roster[1], {
    id: 'w-side', name: '梅 · 线', kind: 'side', thread: '线', collected: false,
    mouse: 'mouse-a', window: 'w-side',
    mouseName: 'mouse-a', mouseAliases: [],
  });
  assert.equal(roster[2].collected, true);
  assert.equal(roster[3].side, undefined);
  assert.equal(roster[3].thread, '旧线', 'an orphaned side still names its thread');
  assert.equal(roster[4].mouse, null, 'no workspace identity -> mouse is null, window still listed');
  assert.equal(roster[5].id, 'w-remote', 'remote windows are addressable too');
  assert.equal(roster[6].mouse, 'mouse-d', 'a workspace field without identity still names its mouse');
});

// ── resolveRecipients ─────────────────────────────────────────────────────

test('resolveRecipients accepts ids and exact names, reports unknown and ambiguous', () => {
  const roster = appRoster([
    ...windows(),
    { id: 'w-main2', transport: 'local', displayName: '梅' },
  ]);
  const good = resolveRecipients(roster, ['w-side', '梅']);
  assert.equal(good.ids.includes('w-side'), true);
  assert.deepEqual(good.ambiguous.get('梅'), ['w-main', 'w-main2'], 'a duplicate name does not pick one silently');
  const bad = resolveRecipients(roster, ['nobody']);
  assert.deepEqual(bad.unknown, ['nobody']);
});

test('resolveRecipients accepts workspace names and reports a workspace with no windows separately', () => {
  const roster = appRoster([
    { id: 'main', workspace: 'seat', displayName: '主窗' },
    { id: 'side', workspace: 'side-only', displayName: '副窗', side: { parentThread: '线' } },
  ]);
  const result = resolveRecipients(roster, ['梅位', '副位', '空位'], {
    workspaceIdOf: name => ({ 梅位: 'seat', 副位: 'side-only', 空位: 'empty' })[name] || null,
    windowForWorkspace: id => ({ seat: 'main', 'side-only': 'side' })[id] || null,
  });

  assert.deepEqual(result.ids, ['main', 'side']);
  assert.deepEqual(result.unknown, ['空位']);
  assert.deepEqual(result.emptyWorkspaces, ['空位']);
});

test('resolveRecipients: a name that collides with Object.prototype is still a real conflict', () => {
  // '__proto__' as an object key would silently set the prototype instead of
  // recording the conflict — the Map keeps it visible (B1 of rev2's rejection).
  const roster = appRoster([
    { id: 'w-1', transport: 'local', displayName: '__proto__' },
    { id: 'w-2', transport: 'local', displayName: '__proto__' },
  ]);
  const r = resolveRecipients(roster, ['__proto__', 'w-1']);
  assert.equal(r.ambiguous.size, 1);
  assert.deepEqual(r.ambiguous.get('__proto__').sort(), ['w-1', 'w-2']);
  assert.deepEqual(r.ids, ['w-1'], 'the unambiguous id still resolves');
  assert.equal(Object.getOwnPropertyDescriptor(r.ambiguous, '__proto__'), undefined,
    'no own slot — only the Map sees the name (a plain object would absorb it into the prototype)');
});

// ── the recipient-picking door ────────────────────────────────────────────

function app(t, { job, identity = {}, roster = windows(), activity = {}, homeKind, notGroupTurnHint } = {}) {
  const turnRecipients = createTurnRecipients();
  const manager = {
    list: () => roster,
    runtime: id => ({
      ...(job === undefined ? {} : { currentJob: job }),
      listSessions: () => ({ sessions: activity[id] ? [{ lastActiveAt: activity[id] }] : [] }),
    }),
  };
  const dispatcher = { selectRecipients: turnRecipients.select };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.mousecrewAgent = 'w-main'; next(); });
  app.use(createGroupRouter({
    hub: { post: () => 'w-main' }, dispatcher, identity,
    requireToken: (_r, _s, n) => n(), attachmentDir: tempAttachments(t), manager, homeKind, notGroupTurnHint,
  }));
  const server = http.createServer(app);
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    t.after(() => { server.closeAllConnections(); server.close(); });
    resolve({ base: `http://127.0.0.1:${server.address().port}`, turnRecipients });
  }));
}

async function post(base, path, body) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test('recipients: picks bind to the live group turn and replace in one turn', async (t) => {
  const job = { opts: { source: 'group', groupTurn: 'turn-1' } };
  const { base, turnRecipients } = await app(t, { job });
  turnRecipients.open('turn-1');
  assert.deepEqual(await post(base, '/api/group/recipients', { to: ['w-side', '梅'] }),
    { status: 200, body: { ok: true, to: ['w-side', 'w-main'] } });
  assert.deepEqual(await post(base, '/api/group/recipients', { to: ['w-remote'] }),
    { status: 200, body: { ok: true, to: ['w-remote'] } }, 'a second call replaces, not merges');
  assert.deepEqual(turnRecipients.take('turn-1'), ['w-remote']);
});

test('recipients: a workspace name picks its window and an empty workspace explains that only orders auto-open', async (t) => {
  const job = { opts: { source: 'group', groupTurn: 'turn-workspace' } };
  const roster = [
    { id: 'main', workspace: 'seat', displayName: '主窗' },
    { id: 'side-old', workspace: 'side-only', displayName: '旧副窗', side: { parentThread: '旧线' } },
    { id: 'side-recent', workspace: 'side-only', displayName: '新副窗', side: { parentThread: '新线' } },
  ];
  const identity = {
    workspaceIdOf: name => ({ 梅位: 'seat', 副位: 'side-only', 空位: 'empty' })[name] || null,
  };
  const { base, turnRecipients } = await app(t, {
    job, identity, roster,
    activity: { 'side-old': '2026-10-01T00:00:00Z', 'side-recent': '2026-11-01T00:00:00Z' },
  });
  turnRecipients.open('turn-workspace');

  assert.deepEqual(await post(base, '/api/group/recipients', { to: ['梅位', '副位'] }), {
    status: 200, body: { ok: true, to: ['main', 'side-recent'] },
  });
  assert.deepEqual(turnRecipients.take('turn-workspace'), ['main', 'side-recent']);

  turnRecipients.open('turn-workspace-empty');
  job.opts.groupTurn = 'turn-workspace-empty';
  const empty = await post(base, '/api/group/recipients', { to: ['空位'] });
  assert.equal(empty.status, 400);
  assert.equal(empty.body.error, 'unknown_recipient');
  assert.match(empty.body.message, /派单.*自动开/);
});

test('recipients: a name that is also an Object.prototype key still rejects, and keeps the old pick', async (t) => {
  const job = { opts: { source: 'group', groupTurn: 'turn-proto' } };
  const turnRecipients = createTurnRecipients();
  const protoWindows = [
    { id: 'w-1', transport: 'local', displayName: '__proto__' },
    { id: 'w-2', transport: 'local', displayName: '__proto__' },
    { id: 'w-3', transport: 'local', displayName: '独' },
  ];
  const manager = {
    list: () => protoWindows,
    runtime: () => ({ currentJob: job }),
  };
  const app_ = express();
  app_.use(express.json());
  app_.use((req, _res, next) => { req.mousecrewAgent = 'w-3'; next(); });
  app_.use(createGroupRouter({
    hub: { post: () => 'w-3' },
    dispatcher: { selectRecipients: turnRecipients.select },
    identity: {}, requireToken: (_r, _s, n) => n(), attachmentDir: tempAttachments(t), manager,
  }));
  const server = http.createServer(app_);
  const base = await new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    t.after(() => { server.closeAllConnections(); server.close(); });
    resolve(`http://127.0.0.1:${server.address().port}`);
  }));
  turnRecipients.open('turn-proto');
  turnRecipients.select('turn-proto', ['w-3']);
  const r = await post(base, '/api/group/recipients', { to: ['__proto__'] });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.error, 'ambiguous_recipient');
  assert.deepEqual(r.body.ambiguous['__proto__'].sort(), ['w-1', 'w-2'],
    'the conflict is reported, with its candidates');
  assert.deepEqual(turnRecipients.take('turn-proto'), ['w-3'],
    'the rejected pick did not overwrite the earlier selection');
});

test('group/post: a __proto__ display-name collision rejects the whole message', async (t) => {
  const stored = [];
  const calls = [];
  const app_ = express();
  app_.use(express.json());
  app_.use(createGroupRouter({
    hub: { post: (m) => { stored.push(m); return 'w-1'; } },
    dispatcher: { fireReplyDispatches: (...args) => calls.push(args), selectRecipients: () => true },
    identity: emptyIdentity, requireToken: (_r, _s, n) => n(), attachmentDir: tempAttachments(t),
    manager: { list: () => [
      { id: 'w-1', transport: 'local', displayName: '__proto__' },
      { id: 'w-2', transport: 'local', displayName: '__proto__' },
    ] },
  }));
  const server = http.createServer(app_);
  const base = await new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    t.after(() => { server.closeAllConnections(); server.close(); });
    resolve(`http://127.0.0.1:${server.address().port}`);
  }));
  const r = await post(base, '/api/group/post', { sender: 'w-1', content: 'x', to: ['__proto__'] });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.error, 'unknown_recipient');
  assert.deepEqual(r.body.unknown, ['__proto__']);
  assert.equal(stored.length, 0, 'nothing stored');
  assert.equal(calls.length, 0, 'nobody woken');
});

test('recipients: bad picks change nothing and list the roster', async (t) => {
  const job = { opts: { source: 'group', groupTurn: 'turn-2' } };
  const turnRecipients = createTurnRecipients();
  const manager = {
    list: () => [...windows(), { id: 'w-main2', transport: 'local', displayName: '梅' }],
    runtime: () => ({ currentJob: job }),
  };
  const dispatcher = { selectRecipients: turnRecipients.select };
  const app_ = express();
  app_.use(express.json());
  app_.use((req, _res, next) => { req.mousecrewAgent = 'w-main'; next(); });
  app_.use(createGroupRouter({
    hub: { post: () => 'w-main' }, dispatcher, identity: {},
    requireToken: (_r, _s, n) => n(), attachmentDir: tempAttachments(t), manager,
  }));
  const server = http.createServer(app_);
  const base = await new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    t.after(() => { server.closeAllConnections(); server.close(); });
    resolve(`http://127.0.0.1:${server.address().port}`);
  }));
  turnRecipients.open('turn-2');
  turnRecipients.select('turn-2', ['w-side']);
  const unknown = await post(base, '/api/group/recipients', { to: ['ghost'] });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.error, 'unknown_recipient');
  assert.deepEqual(unknown.body.unknown, ['ghost']);
  assert.deepEqual(unknown.body.roster.map(row => row.id).sort(),
    ['w-main', 'w-main2', 'w-orphan-side', 'w-plain', 'w-remote', 'w-side', 'w-terminal'],
    'the error lists every pickable window except the collected sides');
  const ambiguous = await post(base, '/api/group/recipients', { to: ['梅'] });
  assert.equal(ambiguous.status, 400);
  assert.equal(ambiguous.body.error, 'ambiguous_recipient');
  assert.deepEqual(ambiguous.body.ambiguous['梅'], ['w-main', 'w-main2']);
  assert.ok(Array.isArray(ambiguous.body.roster), 'the ambiguous error lists choices too');
  assert.deepEqual(turnRecipients.take('turn-2'), ['w-side'], 'the earlier pick survives both errors');
});

test('recipients: only a live App group turn may pick', async (t) => {
  for (const job of [
    undefined,                                            // window in no turn
    { opts: { source: 'dm' } },                           // dm turn
    { opts: { source: 'home-group' } },                   // the home-bridged order group
    { opts: { source: 'lifetick' } },
    { opts: { source: 'background' } },
    { opts: { source: 'group' } },                        // group turn with no token
    { opts: { source: 'group', groupTurn: 'no-such' } },  // stale/closed token
  ]) {
    const { base } = await app(t, { job });
    const r = await post(base, '/api/group/recipients', { to: ['w-side'] });
    assert.equal(r.status, 400, JSON.stringify(job));
    assert.equal(r.body.error, 'not_group_turn');
    assert.match(r.body.message, /App 群/, 'the error says where picking does work');
  }
});

test('recipients: a token the turn already closed cannot pick', async (t) => {
  const job = { opts: { source: 'group', groupTurn: 'turn-gone' } };
  const { base, turnRecipients } = await app(t, { job });
  turnRecipients.open('turn-gone');
  turnRecipients.clear('turn-gone');                      // the turn ended before the tool call
  const r = await post(base, '/api/group/recipients', { to: ['w-side'] });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'not_group_turn');
});

test('roster: ?group=app serves the window roster without collected sides; plain keeps the home shape', async (t) => {
  const manager = { list: () => windows() };
  const app_ = express();
  app_.use(createRosterRouter({ manager }));
  const server = http.createServer(app_);
  const base = await new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    t.after(() => { server.closeAllConnections(); server.close(); });
    resolve(`http://127.0.0.1:${server.address().port}`);
  }));
  const appRosterRes = await fetch(`${base}/api/roster?group=app`).then(r => r.json());
  assert.deepEqual(appRosterRes.roster.map(row => row.id),
    ['w-main', 'w-side', 'w-orphan-side', 'w-terminal', 'w-remote', 'w-plain']);
  const homeRes = await fetch(`${base}/api/roster`).then(r => r.json());
  assert.equal(homeRes.roster.length, 0, 'no homeIdentity in this fixture -> empty home roster, unchanged shape');
});

// ── POST /api/group/post with to ──────────────────────────────────────────

function groupApp(t, calls) {
  const stored = [];
  const broadcastBodies = [];
  const hub = {
    post: (m) => { stored.push(m); return 'w-main'; },
  };
  const dispatcher = { fireReplyDispatches: (...args) => calls.push(args) };
  const app_ = express();
  app_.use(express.json());
  app_.use(createGroupRouter({
    hub, dispatcher: { ...dispatcher, selectRecipients: () => true },
    identity: emptyIdentity, requireToken: (_r, _s, n) => n(),
    attachmentDir: tempAttachments(t), manager: { list: () => windows() },
  }));
  const server = http.createServer(app_);
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    t.after(() => { server.closeAllConnections(); server.close(); });
    resolve({ base: `http://127.0.0.1:${server.address().port}`, stored });
  }));
}

test('group/post: a valid to resolves names to ids, stores and redispatches it', async (t) => {
  const calls = [];
  const { base, stored } = await groupApp(t, calls);
  const r = await post(base, '/api/group/post', { sender: 'w-main', content: 'hi', to: ['w-side', '梅'] });
  assert.equal(r.status, 200);
  assert.deepEqual(stored[0].extraMeta.to.sort(), ['w-main', 'w-side'].sort(), 'names resolved to window ids');
  assert.deepEqual(calls[0][2].sort(), ['w-main', 'w-side'].sort(), 'fireReplyDispatches got the same ids');
});

test('group/post: invalid or unknown to rejects the whole message', async (t) => {
  const calls = [];
  const { base, stored } = await groupApp(t, calls);
  for (const [body, error] of [
    [{ sender: 'w-main', content: 'x', to: 'w-side' }, 'invalid_to'],
    [{ sender: 'w-main', content: 'x', to: [] }, 'invalid_to'],
    [{ sender: 'w-main', content: 'x', to: [7] }, 'invalid_to'],
    [{ sender: 'w-main', content: 'x', to: Array(21).fill('w-side') }, 'invalid_to'],
    [{ sender: 'w-main', content: 'x', to: ['ghost', 'w-side'] }, 'unknown_recipient'],
  ]) {
    const r = await post(base, '/api/group/post', body);
    assert.equal(r.status, 400);
    assert.equal(r.body.error, error);
  }
  assert.equal(stored.length, 0, 'nothing was stored');
  assert.equal(calls.length, 0, 'nobody was woken');
});

test('group/post: an ambiguous name is reported with its candidates', async (t) => {
  const calls = [];
  const stored = [];
  const hub = { post: (m) => { stored.push(m); return 'w-main'; } };
  const app_ = express();
  app_.use(express.json());
  app_.use(createGroupRouter({
    hub,
    dispatcher: { fireReplyDispatches: (...args) => calls.push(args), selectRecipients: () => true },
    identity: emptyIdentity, requireToken: (_r, _s, n) => n(), attachmentDir: tempAttachments(t),
    manager: { list: () => [...windows(), { id: 'w-main2', transport: 'local', displayName: '梅' }] },
  }));
  const server = http.createServer(app_);
  const base = await new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    t.after(() => { server.closeAllConnections(); server.close(); });
    resolve(`http://127.0.0.1:${server.address().port}`);
  }));
  const r = await post(base, '/api/group/post', { sender: 'w-main', content: 'x', to: ['梅'] });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'unknown_recipient');
  assert.deepEqual(r.body.ambiguous['梅'].sort(), ['w-main', 'w-main2']);
  assert.equal(stored.length, 0);
});

test('recipients: the off-turn message says where the reply goes, by which home the mouse lives in', async (t) => {
  const job = { opts: { source: 'dm' } };
  const offTurn = async (homeKind, notGroupTurnHint) => post((await app(t, { job, homeKind, notGroupTurnHint })).base, '/api/group/recipients', { to: ['w-side'] });

  const shellHome = await offTurn('mousecrew');
  assert.equal(shellHome.status, 400);
  assert.equal(shellHome.body.error, 'not_group_turn');
  assert.equal(shellHome.body.message,
    '只在 App 群叫醒你的那一轮能用；家里的群叫醒你的那一轮选不了收件人，回复正文里写 @名字 就能叫到。');

  const alone = await offTurn(null);
  assert.equal(alone.body.message, '只在 App 群叫醒你的那一轮能用。');

  const external = await offTurn('external', 'sample-publish --to。');
  assert.equal(external.body.message, '只在 App 群叫醒你的那一轮能用；sample-publish --to。');
  assert.equal((await offTurn('external')).body.message, alone.body.message);
  assert.equal((await offTurn(null, 'sample-publish --to。')).body.message, alone.body.message);
  assert.equal((await offTurn('mousecrew', 'sample-publish --to。')).body.message, shellHome.body.message);
});
