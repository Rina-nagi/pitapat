const test = require('node:test');
const assert = require('node:assert');
const { createOrderAssignment } = require('../src/lib/order-assignment');
const { WorkspaceRules } = require('../src/lib/workspace');

const identity = {
  workTargetOf: name => (name === 'Companion'
    ? { kind: 'workspace', id: 'companion', workspaceId: 'companion' }
    : { kind: 'unknown', id: name, workspaceId: null }),
  normalizeAgentId: id => id,
};

function rules(rows, liveId = null) {
  const workspace = new WorkspaceRules(rows, [{ id: 'companion' }, { id: 'desk' }]);
  if (liveId) workspace.setCompanionActive({ selected: mains => mains.find(main => main.id === liveId) || null });
  return workspace;
}

const companionRows = [
  { id: 'comp-a', workspace: 'companion' },
  { id: 'comp-b', workspace: 'companion' },
  { id: 'comp-side', workspace: 'companion', side: { parent: 'comp-a' } },
];

test('a threaded order for a companion workspace lands on the live main window', () => {
  const workspace = rules(companionRows, 'comp-b');
  const assignment = createOrderAssignment({ identity, workspace });
  const verdict = assignment.validate('Companion', { thread: '陪伴里几个模型轮着聊' });
  assert.deepEqual(verdict, { target: { kind: 'workspace', id: 'companion', workspaceId: 'companion' } });
  assert.deepEqual(assignment.validateStored({ assignee: 'Companion', thread: '陪伴里几个模型轮着聊' }).target,
    { kind: 'workspace', id: 'companion', workspaceId: 'companion' });
});

test('an order without a thread is accepted for companion once the live main window answers', () => {
  const assignment = createOrderAssignment({ identity, workspace: rules(companionRows, 'comp-b') });
  assert.deepEqual(assignment.validate('Companion', { repo: null }), {
    target: { kind: 'workspace', id: 'companion', workspaceId: 'companion' },
  });
  const withoutLive = createOrderAssignment({ identity, workspace: rules(companionRows) });
  assert.deepEqual(withoutLive.validate('Companion', { thread: 't' }), {
    status: 409,
    body: { error: 'unknown agent "companion"', owners: ['comp-a', 'comp-b'] },
  });
});

test('other workspaces with two main windows still refuse a workspace-level order with the owners listed', () => {
  const workspace = rules([
    { id: 'desk-one', workspace: 'desk' },
    { id: 'desk-two', workspace: 'desk' },
  ]);
  const assignment = createOrderAssignment({
    identity: { ...identity, workTargetOf: () => ({ kind: 'workspace', id: 'desk', workspaceId: 'desk' }) },
    workspace,
  });
  assert.deepEqual(assignment.validate('Desk', { thread: 't' }), {
    status: 409,
    body: { error: 'unknown agent "desk"', owners: ['desk-one', 'desk-two'] },
  });
});