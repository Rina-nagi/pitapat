'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture, access } = require('./acp-workspace-hooks-live-fixture.cjs');

test('AgentManager真入口：起窗补话、拦工具理由、三续放行、环境与PostToolUse不回话', async t => {
  const f = await fixture(t, ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'],
    { hookTool: { name: 'shell', input: { command: 'blocked-shell' } } });
  assert.equal((await f.send('first')).text, 'fixture tool refusal');
  const start = f.inputs().find(row => row.event.hook_event_name === 'SessionStart');
  assert.equal(start.event.source, 'startup');
  assert.equal(f.wire().find(row => row.kind === 'model-input').context, 'startup-context');
  assert.equal(f.wire().filter(row => row.kind === 'continuation').length, 3);
  assert.deepEqual(f.inputs().filter(row => row.event.hook_event_name === 'Stop').map(row => row.event.stop_hook_active), [false, true, true, true]);
  assert.equal(f.journal().filter(row => row.kind === 'stop_limit').length, 1);
  for (const row of f.inputs()) {
    for (const key of Object.keys(access)) assert.equal(row.env[key], null, `${row.event.hook_event_name}: ${key}`);
    assert.ok(row.env.PATH); assert.equal(row.env.ORDINARY, 'workspace-value'); assert.equal(row.env.CLAUDE_PROJECT_DIR, f.work);
  }
  f.configure({ hookTool: { name: 'shell', input: { command: 'allowed-shell' } } });
  assert.equal((await f.send('next')).text, 'fixture tool completed');
  const post = f.wire().find(row => row.kind === 'hook' && row.name === 'postToolUse');
  assert.equal(post.result.stdout, '');
  assert.ok(f.inputs().some(row => row.event.hook_event_name === 'PostToolUse'));
});
