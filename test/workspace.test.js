const test = require('node:test');
const assert = require('node:assert');
const { WorkspaceRules } = require('../src/lib/workspace');
const { normalizeAgent } = require('../src/config');

const crew = [
  { id: 'backend', repos: ['server'], transport: 'local', workDir: '/tmp/b' },
  { id: 'frontend', repos: ['app'], transport: 'remote' },
  { id: 'auditor', repos: ['server'], transport: 'local', workDir: '/tmp/a' },
  { id: 'generalist', transport: 'local', workDir: '/tmp/g' },   // no repos = unrestricted
].map(normalizeAgent);

const W = new WorkspaceRules(crew);

test('an agent may work on a repo it owns', () => {
  assert.equal(W.canWork('backend', 'server').ok, true);
  assert.equal(W.canWork('frontend', 'app').ok, true);
});

test('an agent may NOT be handed work in someone else\'s tree', () => {
  // The refusal is the whole feature: two agents editing one tree each finish their own
  // half of the same file, confidently, and unwinding that is measured in days.
  const v = W.canWork('backend', 'app');
  assert.equal(v.ok, false);
  assert.match(v.reason, /does not own repo "app"/);
});

test('the refusal says who should get it instead', () => {
  assert.deepEqual(W.ownersOf('app'), ['frontend']);
  assert.deepEqual(W.ownersOf('server').sort(), ['auditor', 'backend']);
});

test('unscoped work is allowed anywhere', () => {
  // Forcing a repo onto every chore just makes people invent a fake one.
  assert.equal(W.canWork('backend', null).ok, true);
  assert.equal(W.canWork('backend', undefined).ok, true);
});

test('an agent with no repos list is unrestricted — the single-repo default', () => {
  assert.equal(W.canWork('generalist', 'server').ok, true);
  assert.equal(W.canWork('generalist', 'anything').ok, true);
});

test('unknown agents are refused, not silently allowed', () => {
  assert.equal(W.canWork('ghost', 'server').ok, false);
});

test('a no-main workspace is one assignable owner represented by its workspace id', () => {
  const workspaces = [{ id: 'seat', displayName: '梅位', workDir: '/tmp/seat' }];
  const side = normalizeAgent({
    id: 'side', workspace: 'seat', repos: ['app'], transport: 'local', workDir: '/tmp/seat',
    side: { parentThread: '主线', branch: '实现' },
  }, workspaces);
  const rules = new WorkspaceRules([side], () => workspaces);

  assert.equal(rules.hasWorkspace('seat'), true);
  assert.equal(rules.canWork('seat', 'app').ok, true);
  assert.deepEqual(rules.ownersOf('app'), ['seat']);
});

test('a workspace with one main keeps the main window as its assignment representative', () => {
  const workspaces = [{ id: 'seat', displayName: '梅位', workDir: '/tmp/seat' }];
  const main = normalizeAgent({
    id: 'main', workspace: 'seat', repos: ['app'], transport: 'local', workDir: '/tmp/seat',
  }, workspaces);
  const rules = new WorkspaceRules([main], workspaces);

  assert.deepEqual(rules.ownersOf('app'), ['main']);
});

test('refresh replaces the roster behind existing rule consumers', () => {
  const rules = new WorkspaceRules(crew);
  const replacement = normalizeAgent({
    id: 'replacement', repos: ['app'], transport: 'local', workDir: '/tmp/r',
  });

  rules.refresh([replacement]);

  assert.equal(rules.get('backend'), null);
  assert.equal(rules.canWork('replacement', 'app').ok, true);
  assert.deepEqual(rules.ownersOf('app'), ['replacement']);
});

test('a companion workspace with several main windows answers the live one; other workspaces stay unresolved', () => {
  const rows = [
    { id: 'comp-a', workspace: 'companion', repos: ['app'] },
    { id: 'comp-b', workspace: 'companion', repos: ['app'] },
    { id: 'comp-side', workspace: 'companion', side: { parent: 'comp-a' }, repos: ['app'] },
    { id: 'desk-one', workspace: 'desk', repos: ['docs'] },
    { id: 'desk-two', workspace: 'desk', repos: ['docs'] },
  ];
  const rules = new WorkspaceRules(rows, [{ id: 'companion' }, { id: 'desk' }]);
  rules.setCompanionActive({ selected: mains => mains.find(main => main.id === 'comp-b') || null });

  assert.equal(rules.mainWindow('companion').id, 'comp-b');
  assert.equal(rules.workConfig('companion').id, 'comp-b');
  assert.deepEqual(rules.ownersOf('app'), ['comp-b']);
  assert.equal(rules.mainWindow('desk'), null, 'two main windows elsewhere stay ambiguous');
  assert.deepEqual(rules.ownersOf('docs'), ['desk']);
});
