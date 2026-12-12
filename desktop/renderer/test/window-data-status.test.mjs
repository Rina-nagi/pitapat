import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { all, failOnConsoleErrors, load, mount, settle, text } from './dom-harness.mjs';

failOnConsoleErrors();
const agents = {
  working: { transport: 'local', state: 'busy', displayName: '正在跑的' },
  starting: { transport: 'local', state: 'starting', displayName: '刚起来的' },
  approval: { transport: 'local', state: 'waiting_approval', displayName: '等审批的' },
  idle: { transport: 'local', state: 'idle', displayName: '闲着的' },
  external: { transport: 'terminal', state: 'needs_input', displayName: '外部窗口' },
  bridgedWorking: { transport: 'terminal', state: 'busy', displayName: '乙正在跑的', residence: { device: 'other', name: '乙' } },
  bridgedApproval: { transport: 'terminal', state: 'waiting_approval', displayName: '乙等审批的', residence: { device: 'other', name: '乙' } },
  terminal: { transport: 'terminal', state: 'busy', displayName: '自报忙的终端' },

};

for (const file of ['RestartBackendDialog.jsx', 'UpgradeBackendDialog.jsx']) test(`${file}: interruption list only includes running and approval windows owned by this backend`, async t => {
  const Component = load(file);
  const device = { id: 'remote', name: '远处那台', install: { appVersion: '0.3.0' } };
  const client = { api: async route => { assert.equal(route, '/api/agents/status'); return agents; } };
  const view = await mount(React.createElement(Component, { name: device.name, device, client, agents, onConfirm() {}, onClose() {} }));
  t.after(view.unmount);
  await settle();
  assert.deepEqual(all(view.container, '[aria-label="正在干活的小机"] li').map(text), ['正在跑的', '刚起来的', '等审批的']);
});

test('ungrouped orders render Chinese status and an explicit unknown label', async t => {
  const Component = load('board/BoardUngrouped.jsx');
  const items = { strayProjects: [], lineCount: 0, orders: [{ id: 'WO-one', title: '已开工', status: 'in_progress' }, { id: 'WO-two', title: '新状态', status: 'future-state' }] };
  const view = await mount(React.createElement(Component, { api: async route => { assert.equal(route, '/api/threads?unassigned=1&limit=50'); return { threads: [], nextCursor: null }; }, items, onOpenThread() {} }));
  t.after(view.unmount);
  const rows = all(view.container, '.ungrouped-order');
  assert.equal(rows[0].lastElementChild.textContent, '进行中');
  assert.equal(rows[1].lastElementChild.textContent, '状态未知');
});
