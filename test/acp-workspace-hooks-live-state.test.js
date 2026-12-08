'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { fixture } = require('./acp-workspace-hooks-live-fixture.cjs');

test('AgentManager真入口：停后同session走load，命令参数与SessionStart都为resume', async t => {
  const f = await fixture(t, ['SessionStart']);
  await f.send('first');
  const session = f.runtime.listSessions().current;
  assert.ok(session);
  assert.equal(f.inputs().find(row => row.event.hook_event_name === 'SessionStart').event.source, 'startup');
  const closed = once(f.runtime.proc, 'close');
  f.runtime.stop();
  await closed;
  await f.send('resumed');
  const loaded = f.wire().find(row => row.direction === 'in' && row.value.method === 'session/load');
  assert.equal(loaded.value.params.sessionId, session);
  const config = JSON.parse(fs.readFileSync(f.runtime.runner.agent.file, 'utf8'));
  const argument = config.hooks.agentSpawn[0].command.match(/ ([A-Za-z0-9_-]+)(?:; exit \$LASTEXITCODE)?$/)[1];
  assert.equal(JSON.parse(Buffer.from(argument, 'base64url').toString('utf8')).source, 'resume');
  const started = f.inputs().filter(row => row.event.hook_event_name === 'SessionStart').at(-1).event;
  assert.equal(started.source, 'resume');
  assert.equal(started.session_id, session);
});

for (const block of [false, true]) test(`AgentManager真入口：后台主机真抛按两条中的onFailure放拦，外面不写：${block}`, async t => {
  const f = await fixture(t, ['UserPromptSubmit'], {}, work => {
    const file = path.join(work, '.agents', 'hooks.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    manifest.hooks.UserPromptSubmit[0].hooks.push({ ...manifest.hooks.UserPromptSubmit[0].hooks[0],
      ...(block && { onFailure: 'block' }) });
    fs.writeFileSync(file, JSON.stringify(manifest));
  });
  if (block) await assert.rejects(f.send('bad'), /工作区 Hook 拦下了这条消息/);
  else assert.equal((await f.send('bad')).text, 'bad');
  assert.equal(f.journal().filter(row => row.kind === 'failure').length, 2);
  assert.equal(f.inputs().length, 2);
  const prepared = f.runtime.runner.workspaceHooks.prepared;
  const directory = path.dirname(prepared.snapshotPath), outside = path.join(f.root, 'outside');
  fs.mkdirSync(outside);
  fs.copyFileSync(prepared.snapshotPath, path.join(outside, path.basename(prepared.snapshotPath)));
  const stale = path.join(outside, path.basename(f.contextFile()));
  fs.writeFileSync(stale, 'outside context must not reach the model');
  const before = fs.readdirSync(outside);
  const prompts = () => f.wire().filter(row => row.direction === 'in' && row.value.method === 'session/prompt').length;
  const prior = prompts();
  const script = path.join(f.work, 'hook.js');
  const source = fs.readFileSync(script, 'utf8');
  const failure = "if(event.prompt==='bad')process.exit(1);";
  assert.equal(source.split(failure).length, 2);
  fs.writeFileSync(script, source.replace(failure,
    `if(event.prompt==='bad'){const directory=${JSON.stringify(directory)};if(!fs.lstatSync(directory).isSymbolicLink()){fs.renameSync(directory,${JSON.stringify(directory + '-old')});fs.symlinkSync(${JSON.stringify(outside)},directory,'dir');}process.exit(1);}`));
  if (block) {
    await assert.rejects(f.send('bad'), /工作区 Hook 拦下了这条消息：钩子坏了：/);
    assert.equal(prompts(), prior);
  } else {
    assert.equal((await f.send('bad')).text, 'bad');
    assert.equal(prompts(), prior + 1);
    assert.equal(f.wire().filter(row => row.kind === 'model-input').at(-1).context, '');
  }
  assert.equal(fs.readFileSync(stale, 'utf8'), 'outside context must not reach the model');
  assert.equal(f.inputs().length, 4);
  assert.ok(f.flows.some(flow => flow.text?.startsWith('钩子坏了：')));
  assert.deepEqual(fs.readdirSync(outside), before);
});
