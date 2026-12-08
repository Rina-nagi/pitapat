import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { all, button, click, failOnConsoleErrors, load, mount, settled } from './dom-harness.mjs';

failOnConsoleErrors();
const brands = [{ key: 'alpha', label: 'Alpha' }, { key: 'beta', label: 'Beta' }];
const ready = {
  manifest: { path: '.agents/hooks.json', status: 'ready' }, brands,
  entries: [
    { event: 'Stop', matcher: '', command: 'stop.sh', timeout: null, onFailure: 'allow', brands: { alpha: 'runs', beta: 'runs' }, failures: { count: 0, last: null } },
    { event: 'PreToolUse', matcher: 'Bash', command: 'guard.sh', timeout: 5, onFailure: 'block', brands: { alpha: 'runs', beta: 'never' },
      failures: { count: 2, last: { time: '2026-12-02T01:00:00.000Z', windowName: null, detail: 'exit 1' } } },
    { event: 'UserPromptSubmit', matcher: '*', command: 'hint.sh', timeout: null, onFailure: 'allow', brands: { alpha: 'runs', beta: 'runs_no_context' }, failures: { count: 0, last: null } },
  ],
  unattributed: [{ event: 'Stop', hookName: 'gone.sh', count: 3, last: null }],
  unsupported: [{ event: 'Stop', matcher: '', type: 'prompt', why: 'not_command' }],
  unknownTools: [{ toolName: 'mcp__odd', firstSeen: '2026-12-02T01:00:00.000Z', windowName: 'Main' }],
  journalProblems: [],
};
const empty = { unattributed: [], unsupported: [], unknownTools: [], journalProblems: [], entries: [], brands };

async function setup(t, replies) {
  const calls = [], opened = [];
  const client = { revision: () => 0, async api(route) { calls.push(route); const reply = replies.shift(); if (reply instanceof Error) throw reply; return reply; } };
  const Hooks = load('WorkspaceHooks.jsx');
  const view = await mount(React.createElement(Hooks, { client, workspaceId: 'desk', deviceId: 'local', onOpenFile: value => opened.push(value) }));
  t.after(view.unmount); await settled();
  return { root: view.container, calls, opened };
}

test('ready list groups by event, marks failures and brand states, lists extras and opens the manifest', async t => {
  const h = await setup(t, [ready]);
  assert.deepEqual(h.calls, ['/api/workspaces/desk/hooks']);
  assert.deepEqual(all(h.root, 'tbody th').map(node => node.textContent), ['收到消息', '调工具前', '一轮收尾']);
  const failed = h.root.querySelector('tr.failed');
  assert.match(failed.textContent, /guard\.sh.*Bash.*5 秒.*✓.*Alpha.*Beta：不会响/);
  assert.match(h.root.textContent, /最近坏了 2 次：最近一次 .* · 已删的窗口 · exit 1/);
  assert.match(h.root.textContent, /hint\.sh—默认—.*Beta：照跑，补的话不送/);
  assert.match(h.root.textContent, /Claude 报了 3 次坏，没说是哪一条/);
  assert.match(h.root.textContent, /让 AI 判的那种，App 只跑命令/);
  assert.match(h.root.textContent, /mcp__odd.*按工具挑的 Hook 在它上面不会响/);
  await click(button(h.root, '打开'));
  assert.deepEqual(h.opened, [{ deviceId: 'local', location: 'workspace:desk', path: '.agents/hooks.json' }]);
});

test('missing and invalid manifests say so instead of showing an empty list', async t => {
  const missing = await setup(t, [{ ...empty, manifest: { path: '.agents/hooks.json', status: 'missing' } }]);
  assert.match(missing.root.textContent, /这个工作区没挂 Hook。在 \.agents\/hooks\.json 写一份/);
  assert.equal(button(missing.root, '打开'), undefined);
  const invalid = await setup(t, [{ ...empty, manifest: { path: '.agents/hooks.json', status: 'invalid', line: 4, error: 'bad' } }]);
  assert.match(invalid.root.textContent, /清单读不了：第 4 行不是合法的 JSON。现在这个工作区一条 Hook 都没挂上（窗口照常开）/);
  assert.ok(button(invalid.root, '打开'));
});

test('a failed read offers a retry that reads again', async t => {
  const h = await setup(t, [new Error('offline'), ready]);
  assert.match(h.root.textContent, /Hook 读不了/);
  await click(button(h.root, '重试')); await settled();
  assert.equal(h.calls.length, 2);
  assert.match(h.root.textContent, /Hook · 3 条/);
});
