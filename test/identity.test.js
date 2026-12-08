const test = require('node:test');
const assert = require('node:assert');
const { buildIdentity } = require('../src/lib/identity');
const { normalizeAgent, validateAgents } = require('../src/config');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const MouseBodies = require('../src/lib/mouse-bodies');
const { createDispatchWindowRoute } = require('../src/lib/dispatch-window-route');

const roster = [
  { id: 'backend', displayName: 'backend', aliases: ['be'] },
  { id: 'auditor', displayName: 'reviewer', aliases: ['audit'] },
  { id: 'frontend', displayName: 'frontend', aliases: [] },
].map(normalizeAgent);

const ID = buildIdentity(roster);

test('every name for an agent resolves to its canonical id', () => {
  assert.equal(ID.normalizeAgentId('reviewer'), 'auditor');
  assert.equal(ID.normalizeAgentId('audit'), 'auditor');
  assert.equal(ID.normalizeAgentId('auditor'), 'auditor');
  assert.equal(ID.normalizeAgentId('AUDITOR'), 'auditor');
  assert.equal(ID.normalizeAgentId('  reviewer  '), 'auditor');
});

test('an unknown name passes through untouched', () => {
  assert.equal(ID.normalizeAgentId('alice'), 'alice');
  assert.equal(ID.normalizeAgentId(null), null);
});

test('mentions resolve to canonical ids', () => {
  assert.deepEqual(ID.computeMentionTargets('@backend please look', 'human').sort(), ['backend']);
  assert.deepEqual(ID.computeMentionTargets('@be quick one', 'human'), ['backend']);
});

test('an agent is never woken by its own message — the display-name trap', () => {
  // This is the whole reason ids are normalized before comparing. Comparing the raw
  // sender string 'reviewer' against the id 'auditor' always says "different agent",
  // so the guard silently fails and the agent re-wakes itself in a loop.
  assert.deepEqual(ID.computeMentionTargets('@reviewer noting this for myself', 'reviewer'), []);
  assert.deepEqual(ID.computeMentionTargets('@audit see above', 'auditor'), []);
  assert.deepEqual(ID.computeMentionTargets('@reviewer take a look', 'auditor'), []);
});

test('one message can wake several agents, without duplicates', () => {
  const t = ID.computeMentionTargets('@backend and @frontend and @be again', 'human').sort();
  assert.deepEqual(t, ['backend', 'frontend']);
});

test('nested names resolve to the longest match — secondary-window ids stay put', () => {
  const nested = buildIdentity([
    { id: 'onigiri', displayName: '饭团', aliases: [] },
    { id: 'onigiri-second', displayName: '饭团 · 压缩和换窗', aliases: [] },
  ].map(normalizeAgent));
  assert.deepEqual(nested.computeMentionTargets('@饭团 · 压缩和换窗 看一下', 'human'), ['onigiri-second']);
  assert.deepEqual(nested.computeMentionTargets('@饭团 看一下', 'human'), ['onigiri']);
  assert.deepEqual(nested.computeMentionTargets('@饭团 · 压缩和换窗 和 @饭团 都看', 'human').sort(),
    ['onigiri', 'onigiri-second']);
  assert.deepEqual(nested.computeMentionTargets('@饭团们', 'human'), ['onigiri']);
});

test('the sender is excluded after resolution, not before', () => {
  const nested = buildIdentity([
    { id: 'onigiri', displayName: '饭团', aliases: [] },
    { id: 'onigiri-second', displayName: '饭团 · 压缩和换窗', aliases: [] },
  ].map(normalizeAgent));
  // Excluding the sender's name first would leave "@饭团" inside the string and wake it.
  assert.deepEqual(nested.computeMentionTargets('@饭团 · 压缩和换窗 看一下', 'onigiri-second'), []);
  assert.deepEqual(nested.computeMentionTargets('@饭团 · 压缩和换窗 看一下', '饭团 · 压缩和换窗'), []);
});

test('a bare name is not a mention — the @ is required', () => {
  assert.deepEqual(ID.computeMentionTargets('backend is fine', 'human'), []);
});

test('displayNameOf survives being handed an id or any alias', () => {
  assert.equal(ID.displayNameOf('auditor'), 'reviewer');
  assert.equal(ID.displayNameOf('audit'), 'reviewer');
  assert.equal(ID.displayNameOf('nobody'), 'nobody');
});

test('empty and non-string content does not throw', () => {
  assert.deepEqual(ID.computeMentionTargets('', 'human'), []);
  assert.deepEqual(ID.computeMentionTargets(null, 'human'), []);
  assert.deepEqual(ID.computeMentionTargets(undefined, 'human'), []);
});

test('duplicate same-workspace mentions prefer group, then direct, then roster order', () => {
  const duplicate = buildIdentity([
    { id: 'first', displayName: 'same', workspace: 'shared', model: 'model-a' },
    { id: 'second', displayName: 'same', workspace: 'shared', model: 'model-b' },
  ].map(normalizeAgent));
  assert.deepEqual(duplicate.computeMentionTargets('@same hello', 'human'), ['first']);
  assert.deepEqual(duplicate.computeMentionTargets('@same hello', 'human', {
    direct: { first: '2026-01-01T00:00:00.000Z', second: '2026-01-02T00:00:00.000Z' },
  }), ['second']);
  assert.deepEqual(duplicate.computeMentionTargets('@same hello', 'human', {
    group: { first: '2026-01-03T00:00:00.000Z' },
    direct: { second: '2026-01-04T00:00:00.000Z' },
  }), ['first']);
});

test('workspace mouse mentions prefer the main, then the most recently spoken side', () => {
  const workspaces = [{ id: 'seat', displayName: '梅', homeIdentity: { id: 'mouse-a', aliases: ['梅鼠'] } }];
  const mainAndSide = [
    normalizeAgent({ id: 'main', workspace: 'seat', displayName: '旧主名' }, workspaces),
    normalizeAgent({ id: 'side', workspace: 'seat', displayName: '旧副名', side: {} }, workspaces),
  ];
  assert.deepEqual(buildIdentity(mainAndSide, workspaces)
    .computeMentionTargets('@梅鼠 看一下', 'human', { spoken: { side: '2026-10-27T00:00:00Z' } }), ['main']);
  const sides = [
    normalizeAgent({ id: 'side-old', workspace: 'seat', displayName: '旧副', side: {} }, workspaces),
    normalizeAgent({ id: 'side-new', workspace: 'seat', displayName: '新副', side: {} }, workspaces),
  ];
  assert.deepEqual(buildIdentity(sides, workspaces).computeMentionTargets('@梅鼠 看一下', 'human', {
    spoken: { 'side-old': '2026-10-26T00:00:00Z', 'side-new': '2026-10-27T00:00:00Z' },
  }), ['side-new']);
});

test('workspace names normalize to the workspace when no main window exists', () => {
  const workspaces = [
    { id: 'seat', displayName: '梅位', homeIdentity: { id: 'mouse-a', name: '梅鼠', aliases: ['小梅'] } },
  ];
  const identity = buildIdentity([
    normalizeAgent({ id: 'side', workspace: 'seat', displayName: '梅鼠 · 主线', aliases: ['副窗别名'], side: {} }, workspaces),
  ], workspaces);

  for (const name of ['seat', 'SEAT', '梅位', 'mouse-a', 'MOUSE-A', '梅鼠', '小梅']) {
    assert.equal(identity.normalizeAgentId(name), 'seat', name);
    assert.equal(identity.workspaceIdOf(name), 'seat', name);
  }
  assert.equal(identity.normalizeAgentId('side'), 'side');
  assert.equal(identity.normalizeAgentId('副窗别名'), 'side');
  assert.equal(identity.windowOf('副窗别名').id, 'side');
});

test('an exact window name wins over a colliding workspace name', () => {
  const workspaces = [
    { id: 'seat', displayName: '撞名', homeIdentity: { id: 'mouse-a', aliases: ['side-window'] } },
    { id: 'other', displayName: '另一位' },
  ];
  const identity = buildIdentity([
    normalizeAgent({ id: 'side-window', workspace: 'other', displayName: '撞名' }, workspaces),
  ], workspaces);

  assert.equal(identity.normalizeAgentId('side-window'), 'side-window');
  assert.equal(identity.normalizeAgentId('撞名'), 'side-window');
  assert.deepEqual(identity.computeMentionTargets('@撞名', 'human'), ['side-window']);
  assert.equal(identity.workspaceIdOf('side-window'), 'other');
  assert.deepEqual(identity.workTargetOf('side-window'), {
    kind: 'window', id: 'side-window', workspaceId: 'other',
  });
  assert.equal(identity.sameMouse('side-window', 'other'), true);
});

test('mentions keep all workspace and window candidates when their names collide', () => {
  const workspaces = [
    { id: 'first-seat', displayName: '共名' },
    { id: 'second-seat', displayName: '第二岗位' },
  ];
  const identity = buildIdentity([
    normalizeAgent({ id: 'first-main', workspace: 'first-seat', displayName: '第一窗口' }, workspaces),
    normalizeAgent({ id: 'second-main', workspace: 'second-seat', displayName: '共名' }, workspaces),
  ], workspaces);

  assert.deepEqual(identity.computeMentionTargets('@共名', 'human', {
    spoken: {
      'first-main': '2026-11-03T10:00:00Z',
      'second-main': '2026-11-03T09:00:00Z',
    },
  }), ['first-main']);
});

test('sameMouse relates every name unique to one workspace without changing normalization', () => {
  const workspaces = [
    { id: 'seat', displayName: '梅位', homeIdentity: { id: 'mouse-a', name: '梅鼠', aliases: ['小梅'] } },
    { id: 'other-seat', displayName: '竹位', homeIdentity: { id: 'mouse-b', aliases: ['竹鼠'] } },
  ];
  const identity = buildIdentity([
    normalizeAgent({ id: 'old', workspace: 'seat', displayName: '共用窗名', aliases: ['旧线别名'], side: {} }, workspaces),
    normalizeAgent({ id: 'recent', workspace: 'seat', displayName: '共用窗名', aliases: ['新线别名'], side: {} }, workspaces),
    normalizeAgent({ id: 'other', workspace: 'other-seat', displayName: '别鼠' }, workspaces),
  ], workspaces);
  for (const name of [
    'seat', 'mouse-a', 'old', 'recent', '梅位', '梅鼠', '小梅',
    '共用窗名', '旧线别名', '新线别名',
  ]) {
    assert.equal(identity.sameMouse('recent', name), true, name);
  }
  assert.equal(identity.sameMouse('recent', 'other'), false);
  assert.equal(identity.sameMouse('recent', 'other-seat'), false);
  assert.equal(identity.sameMouse('unknown', 'unknown'), false);
  assert.equal(identity.normalizeAgentId('共用窗名'), '共用窗名',
    'ambiguous window names do not change window-specific normalization');
});

test('a stable workspace id outranks another mouse window display name for every identity reader', () => {
  const workspaces = [
    { id: 'seat', displayName: 'First seat' },
    { id: 'other-seat', displayName: 'Other seat' },
  ];
  const identity = buildIdentity([
    normalizeAgent({ id: 'a-main', workspace: 'seat', displayName: 'First window' }, workspaces),
    normalizeAgent({ id: 'b-main', workspace: 'other-seat', displayName: 'seat' }, workspaces),
  ], workspaces);

  assert.equal(identity.normalizeAgentId('seat'), 'a-main');
  assert.equal(identity.workspaceIdOf('seat'), 'seat');
  assert.equal(identity.sameMouse('seat', 'a-main'), true);
  assert.equal(identity.sameMouse('seat', 'b-main'), false);
  assert.deepEqual(identity.workTargetOf('seat'), {
    kind: 'workspace', id: 'a-main', workspaceId: 'seat',
  });
});

test('stable ids stay authoritative and all identity readers choose the same mouse', () => {
  const workspaces = [
    { id: 'seat', displayName: 'Caller' },
    { id: 'other-seat', displayName: 'Other',
      homeIdentity: { id: 'caller-window', name: 'Other Mouse', aliases: ['seat'] } },
  ];
  const rows = [
    { id: 'CALLER-WINDOW', workspace: 'seat', displayName: 'Caller window' },
    { id: 'caller-side', workspace: 'seat', displayName: 'Caller side', side: {} },
    { id: 'other-window', workspace: 'other-seat', displayName: 'Other window' },
  ];
  for (const reverse of [false, true]) {
    const orderedWorkspaces = reverse ? [...workspaces].reverse() : workspaces;
    const orderedRows = reverse ? [...rows].reverse() : rows;
    const identity = buildIdentity(
      orderedRows.map(row => normalizeAgent(row, orderedWorkspaces)), orderedWorkspaces,
    );
    assert.equal(identity.sameMouse('seat', 'caller-side'), true,
      `a workspace id outranks another mouse alias reverse=${reverse}`);
    assert.equal(identity.sameMouse('seat', 'other-window'), false, `alias collision reverse=${reverse}`);
    assert.equal(identity.sameMouse('caller-window', 'other-window'), false,
      `case-insensitive id collision reverse=${reverse}`);
    assert.equal(identity.sameMouse('caller-window', 'seat'), true,
      `window id wins over another mouse home id reverse=${reverse}`);
    assert.equal(identity.sameMouse('CALLER-WINDOW', 'other-seat'), false,
      `window id stays on its own workspace reverse=${reverse}`);
    assert.equal(identity.normalizeAgentId('caller-window'), 'CALLER-WINDOW');
    assert.equal(identity.workspaceIdOf('caller-window'), 'seat');
    assert.deepEqual(identity.workTargetOf('seat'), {
      kind: 'workspace', id: 'CALLER-WINDOW', workspaceId: 'seat',
    });
    assert.equal(identity.sameMouse('other-seat', 'other-window'), true,
      `unambiguous ids reverse=${reverse}`);
  }
});

test('identity stays ambiguous across two workspaces while mentions keep the existing recent-window path', () => {
  const workspaces = [
    { id: 'first-seat', displayName: '撞名位', homeIdentity: { id: 'first-home', name: '撞名鼠', aliases: ['撞名别名'] } },
    { id: 'second-seat', displayName: '撞名位', homeIdentity: { id: 'second-home', name: '撞名鼠', aliases: ['撞名别名'] } },
  ];
  const identity = buildIdentity([
    normalizeAgent({ id: 'first', workspace: 'first-seat', displayName: '撞名窗' }, workspaces),
    normalizeAgent({ id: 'second', workspace: 'second-seat', displayName: '撞名窗' }, workspaces),
  ], workspaces);

  for (const name of ['撞名位', '撞名鼠', '撞名别名', '撞名窗']) {
    assert.equal(identity.sameMouse(name, 'first'), false, name);
    assert.equal(identity.sameMouse(name, 'second'), false, name);
    assert.equal(identity.workspaceIdOf(name), null, name);
    assert.equal(identity.normalizeAgentId(name), name, name);
    assert.deepEqual(identity.computeMentionTargets(`@${name}`, 'sender'), ['first'], name);
  }
  assert.deepEqual(identity.computeMentionTargets('@撞名鼠', 'sender', {
    spoken: { second: '2026-11-03T00:00:00Z' },
  }), ['second']);
  assert.equal(identity.sameMouse('first-home', 'first'), true);
  assert.equal(identity.sameMouse('second-home', 'second'), true);
});

test('body registration preserves legal workspace and window ambiguity through the named order route', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-registered-ambiguity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspaces = [
    { id: 'first-seat', displayName: '撞名位', workDir: path.join(dir, 'first'),
      homeIdentity: { id: 'first-home', name: '第一鼠', aliases: [] } },
    { id: 'second-seat', displayName: '撞名位', workDir: path.join(dir, 'second'),
      homeIdentity: { id: 'second-home', name: '第二鼠', aliases: [] } },
  ];
  const rows = [
    { id: 'first', workspace: 'first-seat', displayName: '第一窗' },
    { id: 'second', workspace: 'second-seat', displayName: '第二窗' },
    { id: 'first-side', workspace: 'first-seat', displayName: '第一窗',
      side: { parent: 'first', branch: '第一分支', parentThread: '主线', collected: false } },
  ].map(row => ({ ...row, transport: 'local', runner: 'pi', permissions: 'never',
    pi: { command: ['fixture-pi'], provider: 'fixture', model: 'fixture', extensions: [], args: [] } }));
  assert.deepEqual(validateAgents(rows, workspaces).errors, []);
  const agents = rows.map(row => normalizeAgent(row, workspaces));
  const bodyOptions = { file: path.join(dir, 'bodies.json'), workspaces: () => workspaces,
    bindings: () => [{ id: 'body-key', binding: { device: 'body-device', entries: [] } }] };
  const bodies = new MouseBodies(bodyOptions);
  bodies.add('first-home', 'body-device');
  bodies.add('second-home', 'body-device');
  const registered = buildIdentity(agents, workspaces, new MouseBodies(bodyOptions));
  assert.deepEqual(agents.map(agent => registered.originalStatus(agent)), [true, true, true]);
  const manager = { get: id => agents.find(agent => agent.id === id) };
  const delivered = [];
  const route = createDispatchWindowRoute({ manager, identity: registered, config: { workspaces },
    getRouter: () => null, say() {}, hub: { post() {} } });
  const deliver = async id => { delivered.push(id); return id; };
  for (const name of ['撞名位', '第一窗']) {
    assert.equal(buildIdentity(agents, workspaces).normalizeAgentId(name), name);
    assert.equal(registered.isKnown(name), true);
    assert.equal(registered.normalizeAgentId(name), name);
    assert.equal(registered.resolveWindow(name, manager), null);
    assert.equal(await route.routeWorkspace(name, '派单原话', 'human', { orderRef: { id: 'ORDER-1' } }, deliver), null);
  }
  assert.deepEqual(delivered, []);
  assert.equal(registered.normalizeAgentId('第一鼠'), 'first');
  assert.deepEqual(await route.routeWorkspace('第一鼠', '正确的单', 'human', {}, deliver),
    { handled: true, result: 'first' });
  assert.deepEqual(delivered, ['first']);
  assert.deepEqual(registered.computeMentionTargets('@撞名位', 'human', {
    spoken: { second: '2026-11-03T00:00:00Z' },
  }, [], manager), ['second']);
});

test('home mouse identity groups unseated windows without changing the other identity indexes', () => {
  // cfgFor（bridged-roster.js）现在把鼠 id 和鼠名放进 aliases，compile 照它建
  // trigger——@鼠id 和 @鼠名都叫得到经桥窗口。
  const rows = [
    { id: 'member-main', displayName: 'Member main', workspace: null, bridged: true, workspaceIdentity: { id: 'member' }, aliases: ['member'] },
    { id: 'member-side', displayName: 'Member side', workspace: null, bridged: true, workspaceIdentity: { id: 'member' }, aliases: ['member'], side: {} },
    { id: 'other', displayName: 'Other', workspace: null, bridged: true, workspaceIdentity: { id: 'other-member' } },
    { id: 'unseated-one', displayName: 'Plain one', workspace: null },
    { id: 'unseated-two', displayName: 'Plain two', workspace: null },
  ];
  const identity = buildIdentity(rows);
  for (const name of ['member', 'member-main', 'member-side', 'Member side']) {
    assert.equal(identity.sameMouse(name, 'member-main'), true, name);
  }
  assert.equal(identity.sameMouse('other-member', 'member-main'), false);
  assert.equal(identity.sameMouse('unseated-one', 'unseated-two'), false);
  assert.equal(identity.sameMouse('unseated-one', 'unseated-one'), true);
  assert.equal(identity.normalizeAgentId('member'), 'member');
  assert.equal(identity.isKnown('member'), true);
  assert.equal(identity.workspaceIdOf('member'), null);
  assert.equal(identity.displayNameOf('member'), 'member');
  assert.deepEqual(identity.computeMentionTargets('@member-main', 'human'), ['member-main']);
  assert.deepEqual(identity.computeMentionTargets('@member hello', 'human'), ['member-main']);
});

test('home mouse grouping cannot collide with the local workspace namespace or override stable local names', () => {
  const workspaces = [{ id: 'member', displayName: 'Local member' }];
  const local = normalizeAgent({ id: 'local', workspace: 'member' }, workspaces);
  const remote = [
    { id: 'remote-main', workspace: null, workspaceIdentity: { id: 'member' } },
    { id: 'remote-side', workspace: null, workspaceIdentity: { id: 'member' } },
  ];
  for (const rows of [[local, ...remote], [...remote, local]]) {
    const identity = buildIdentity(rows, workspaces);
    assert.equal(identity.sameMouse('remote-main', 'remote-side'), true);
    assert.equal(identity.sameMouse('local', 'remote-main'), false);
    assert.equal(identity.sameMouse('member', 'local'), true);
    assert.equal(identity.sameMouse('member', 'remote-side'), false);
  }
});

test('replacing identity data changes the model read at message time', () => {
  const identity = buildIdentity([{ id: 'window', displayName: 'window', model: 'old' }]);
  assert.equal(identity.modelOf('window'), 'old');
  identity.replace([{ id: 'window', displayName: 'window', model: 'new' }]);
  assert.equal(identity.modelOf('window'), 'new');
});

test('object prototype names remain ordinary identity data', () => {
  const identity = buildIdentity([normalizeAgent({
    id: 'constructor', displayName: 'constructor', aliases: ['__proto__'],
    model: 'prototype-model', transport: 'local', workDir: '/tmp/prototype-name',
  })]);

  assert.equal(identity.normalizeAgentId('__proto__'), 'constructor');
  assert.deepEqual(identity.computeMentionTargets('@__proto__ hello', 'human'), ['constructor']);
  assert.equal(identity.displayNameOf('constructor'), 'constructor');
  assert.equal(identity.modelOf('constructor'), 'prototype-model');
  assert.equal(Object.hasOwn(identity.displayNames, 'constructor'), true);
  assert.equal(Object.hasOwn(identity.aliasToId, '__proto__'), true);

  identity.replace([normalizeAgent({
    id: '__proto__', displayName: '__proto__', aliases: ['constructor'],
    model: 'replacement-model', transport: 'local', workDir: '/tmp/replacement-name',
  })]);
  assert.equal(identity.normalizeAgentId('constructor'), '__proto__');
  assert.deepEqual(identity.computeMentionTargets('@constructor hello', 'human'), ['__proto__']);
  assert.equal(identity.modelOf('__proto__'), 'replacement-model');
});
