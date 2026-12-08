'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WorkspaceHooks = require('../src/lib/workspace-hooks');
const selectHooks = require('../kit/core/hooks/selectHooks');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-hooks-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.agents'));
  return { root, file: path.join(root, '.agents', 'hooks.json'), hooks: new WorkspaceHooks(root, 'window-a') };
}

const command = 'printf  "%s"  "$变量" \'single quoted\'';
const settings = { hooks: {
  PreToolUse: [{ matcher: 'Bash|Read', hooks: [{ type: 'command', command, timeout: 12, onFailure: 'block', extra: true }] }],
  Stop: [{ hooks: [{ type: 'prompt', prompt: 'check' }] }],
  SessionEnd: [{ hooks: [{ type: 'command', command: 'exit 0' }] }],
} };

test('workspace snapshot preserves command bytes and all unsupported entries, and lasts until cleared', t => {
  const { root, file, hooks } = fixture(t);
  fs.writeFileSync(file, JSON.stringify(settings));
  const result = hooks.prepare();
  assert.equal(result.status, 'ready');
  assert.equal(result.unsupported.length, 2);
  assert.deepEqual(result.unsupported.map(entry => entry.hook), [settings.hooks.Stop[0].hooks[0], settings.hooks.SessionEnd[0].hooks[0]]);
  const snapshot = JSON.parse(fs.readFileSync(result.snapshotPath, 'utf8'));
  assert.deepEqual(snapshot, settings);
  assert.deepEqual(Buffer.from(snapshot.hooks.PreToolUse[0].hooks[0].command), Buffer.from(command));
  assert.equal(selectHooks(result, { hook_event_name: 'PreToolUse', tool_name: 'Bash' }).length, 1);
  assert.equal(selectHooks(result, { hook_event_name: 'PreToolUse', tool_name: 'BashExtra' }).length, 0);
  assert.equal(selectHooks(result, { hook_event_name: 'SessionEnd' }).length, 0);
  fs.writeFileSync(file, '{"hooks":{}}');
  assert.deepEqual(JSON.parse(fs.readFileSync(result.snapshotPath, 'utf8')), settings);
  assert.equal(result.journalPath, path.join(root, '.mousecrew', 'hooks', 'window-a.log.jsonl'));
  hooks.clear();
  assert.equal(fs.existsSync(result.snapshotPath), false);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"hooks":{}}');
});

test('missing manifest is distinct from malformed JSON, extra top key, and missing command', async t => {
  const { file, hooks } = fixture(t);
  assert.deepEqual(hooks.prepare(), { status: 'missing' });
  for (const [text, reason] of [
    ['{private content', /invalid JSON/],
    ['{"hooks":{},"permissions":{}}', /only the hooks key/],
    ['{"hooks":{"PreToolUse":[{"hooks":[{"type":"command"}]}]}}', /PreToolUse\[0\].hooks\[0\].command/],
    ['{"hooks":{"Stop":{}}}', /hooks.Stop/],
    ['{"hooks":{"PreToolUse":[{"matcher":"[","hooks":[]}]}}', /matcher/],
  ]) {
    await t.test(reason.source, () => {
      fs.writeFileSync(file, text);
      const result = hooks.prepare();
      assert.equal(result.status, 'invalid');
      assert.match(result.error, reason);
      assert.equal(result.snapshotPath, undefined);
    });
  }
});

test('snapshots and deletion use the existing .mousecrew directory gate', async t => {
  const { root, file, hooks } = fixture(t);
  fs.writeFileSync(file, JSON.stringify(settings));
  assert.equal(hooks.prepare().status, 'ready');
  hooks.clear();
  fs.rmdirSync(path.join(root, '.mousecrew', 'hooks'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.symlinkSync(outside, path.join(root, '.mousecrew', 'hooks'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(hooks.prepare().status, 'invalid');
  assert.throws(() => hooks.clear(), /symbolic link|different place/);
  assert.deepEqual(fs.readdirSync(outside), []);
  for (const id of ['../escape', '..', 'x/y', 'x\\y', '']) {
    assert.throws(() => new WorkspaceHooks(root, id).clear(), /window id/);
  }
});
