'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, until, rows } = require('./acp-workspace-hooks-live-fixture.cjs');

const skip = (process.platform === 'win32' && 'chmod does not make a directory read-only on Windows')
  || (process.getuid?.() === 0 && 'root ignores directory permissions');

test('AgentManager真入口：新一轮开头钩子目录写不进、收尾前又能写了，收尾不指向上一轮的记录；下一轮照常', { skip }, async t => {
  const f = await fixture(t, ['PreToolUse', 'Stop']);
  const hooks = f.runtime.runner.workspaceHooks;
  const directory = path.dirname(hooks.prepared.snapshotPath), record = `${hooks.prepared.snapshotPath}.turn.jsonl`;
  const stops = () => f.inputs().filter(row => row.event.hook_event_name === 'Stop').map(row => row.event.transcript_path ?? null);
  await f.send('first');
  assert.deepEqual(stops(), [record, record, record, record]);
  const old = rows(record)[0];
  assert.equal(old.message.content, 'first');
  f.configure({ hookTool: { name: 'shell', input: { command: 'slow' } } });
  fs.chmodSync(directory, 0o500);
  let second;
  try {
    second = f.send('second');
    await until(() => fs.existsSync(f.slowStarted), 'the tool hook after the new turn failed to start');
    assert.equal(rows(record)[0].uuid, old.uuid);
    assert.equal(JSON.parse(fs.readFileSync(hooks.paths.counter, 'utf8')).turn, old.uuid);
  } finally { fs.chmodSync(directory, 0o700); }
  await second;
  const afterFirst = stops().slice(4);
  assert.ok(afterFirst.length >= 1);
  assert.deepEqual(afterFirst, afterFirst.map(() => null));
  f.configure({});
  const before = stops().length;
  await f.send('third');
  assert.deepEqual(stops().slice(before), [record, record, record, record]);
  assert.equal(rows(record)[0].message.content, 'third');
});
