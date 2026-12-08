'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const validateManifest = require('../kit/core/hooks/validateManifest');
const { attachWorkspaceHooks } = require('../src/lib/runners/claude-workspace-hooks');
const ClaudeHookFiles = require('../src/lib/claude-hook-files');
const ClaudeHookPlan = require('../src/lib/claude-hook-plan');
const { workspaceHookBrands } = require('../src/lib/runners');
const { fixture, ROOT, SETTINGS, LOCAL, MANIFEST, SECRET, command, group, source, encoded,
  originals, backups, preview, move, assertOpaque } = require('./fixtures/claude-hook-move.cjs');

test('预览保留收尾以外读转录/独有工具/非命令/非五时机，收尾读转录可搬，真实搬入保原对象和其它键，备份与attach入口读回不丢', async t => {
  const h = await fixture(t);
  h.write('脚本 有空格.sh', '#!/bin/sh\n# transcript_path\nprintf done\n');
  const native = source({
    SessionStart: [group('', command('echo new-start', { timeout: 9, onFailure: 'block', custom: { preserve: true } }))],
    PreToolUse: [group('Task', command('echo task')), group('Bash', command('echo already'))],
    PostToolUse: [group('Bash', command('echo new-post'))],
    Stop: [group('', command('echo transcript_path'))],
    Notification: [group('', command('echo notification'))],
    SessionEnd: [group('', command('echo end'))],
    StopFailure: [group('', command('echo failed'))],
    PostToolUseFailure: [group('*', command('echo post-failed'))],
    UserPromptSubmit: [group('', { type: 'prompt', prompt: 'never expose this prompt' }),
      group('', command('"./脚本 有空格.sh" --flag'))],
  });
  const local = source({ UserPromptSubmit: [group('', command('echo local'))] });
  const existing = { hooks: { PreToolUse: [group('Bash', command('echo already', { timeout: 2 }))] } };
  h.json(SETTINGS, native); h.json(LOCAL, local); h.json(MANIFEST, existing);
  fs.chmodSync(h.file(SETTINGS), 0o660);
  const before = originals(h);
  assert.ok(fs.readFileSync(h.file(SETTINGS), 'utf8').includes(SECRET));
  const planned = await preview(h);
  assertOpaque(planned);
  assert.deepEqual(planned.movable.map(entry => entry.command),
    ['echo new-start', 'echo new-post', 'echo transcript_path', 'echo local']);
  assert.deepEqual(planned.already.map(entry => entry.command), ['echo already']);
  assert.deepEqual(planned.staying.map(entry => entry.why),
    ['claude_only_tool', 'event', 'event', 'event', 'event', 'not_command', 'reads_transcript']);
  assert.match(planned.fingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(originals(h), before); assert.deepEqual(backups(h), []);
  const result = await move(h, planned.fingerprint);
  assert.equal(result.status, 200); assertOpaque(result.body); assert.equal(result.body.manifest, MANIFEST);
  const expectedNative = structuredClone(native);
  delete expectedNative.hooks.SessionStart;
  expectedNative.hooks.PreToolUse.splice(1, 1);
  delete expectedNative.hooks.PostToolUse;
  delete expectedNative.hooks.Stop;
  const expectedLocal = structuredClone(local); delete expectedLocal.hooks;
  assert.deepEqual(fs.readFileSync(h.file(SETTINGS)), encoded(expectedNative));
  assert.deepEqual(fs.readFileSync(h.file(LOCAL)), encoded(expectedLocal));
  assert.equal(fs.statSync(h.file(SETTINGS)).mode & 0o7777, before[SETTINGS].mode);
  const actual = JSON.parse(fs.readFileSync(h.file(MANIFEST), 'utf8'));
  const expected = structuredClone(existing);
  expected.hooks.SessionStart = native.hooks.SessionStart;
  expected.hooks.PostToolUse = native.hooks.PostToolUse;
  expected.hooks.Stop = native.hooks.Stop;
  expected.hooks.UserPromptSubmit = local.hooks.UserPromptSubmit;
  assert.deepEqual(actual, expected); assert.deepEqual(fs.readFileSync(h.file(MANIFEST)), encoded(expected));
  assert.equal(validateManifest(actual).supported.length, 5); assert.equal(result.body.backups.length, 3);
  for (const backup of result.body.backups) {
    assert.ok(path.isAbsolute(backup.absolutePath));
    assert.equal(backup.path, `.mousecrew/hooks-backup/${path.basename(backup.absolutePath)}`);
    assert.equal(fs.realpathSync(h.file(backup.path)), backup.absolutePath);
    assert.match(path.basename(backup.absolutePath), /^(?:hooks|settings|settings\.local)\.json\.\d{8}-\d{6}(?:-\d+)?$/);
    assert.deepEqual(fs.readFileSync(backup.absolutePath), before[backup.of].bytes);
  }
  const notices = [];
  const runner = { workspaceSession: {}, _workspaceNotice: (...notice) => notices.push(notice) };
  const spawn = { args: ['--settings', '{}'] };
  attachWorkspaceHooks(runner, spawn, { workDir: h.workDir, id: 'attach-proof' }, {});
  assert.deepEqual(notices, []);
  const attached = JSON.parse(spawn.args[spawn.args.indexOf('--settings') + 1]);
  assert.deepEqual(attached.hooks, expected.hooks);
  assert.equal(validateManifest({ hooks: attached.hooks }).supported.length, 5);
  assert.equal((await preview(h)).movable.length, 0);
  assert.ok((await h.call('GET', ROOT)).body.entries.length === 5);
});

test('换成win32工具分法仍相同：Task留下而Bash可搬，不把禁平台当工具能力', async t => {
  const h = await fixture(t);
  h.json(SETTINGS, source({ PreToolUse: [group('Task', command('task')), group('Bash', command('bash'))] }));
  const native = await preview(h);
  const files = new ClaudeHookFiles(h.workDir);
  const snapshot = await files.snapshot();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  let simulated;
  try {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    simulated = await new ClaudeHookPlan(snapshot, workspaceHookBrands(), files.root).build();
  } finally { Object.defineProperty(process, 'platform', platform); }
  assert.deepEqual(simulated.movable, native.movable); assert.deepEqual(simulated.staying, native.staying);
  assert.equal(simulated.staying[0].why, 'claude_only_tool'); assert.equal(simulated.movable[0].command, 'bash');
});

test('读转录的钩子：收尾上的在每家都声明收尾带这一轮记录时才可搬，别的时机照旧留', async t => {
  const h = await fixture(t);
  h.write('reads.sh', '#!/bin/sh\n# transcript_path\n');
  h.json(SETTINGS, source({ Stop: [group('', command('./reads.sh'))], PreToolUse: [group('Bash', command('./reads.sh'))],
    PostToolUse: [group('Bash', command('echo plain'))] }));
  const files = new ClaudeHookFiles(h.workDir);
  const snapshot = await files.snapshot();
  const plan = async brands => {
    const built = await new ClaudeHookPlan(snapshot, brands, files.root).build();
    return { movable: built.movable.map(entry => [entry.event, entry.command]),
      staying: built.staying.map(entry => [entry.event, entry.why]) };
  };
  const brands = workspaceHookBrands();
  assert.ok(brands.length >= 3 && brands.every(brand => brand.stopTranscript === true));
  assert.deepEqual(await plan(brands), { movable: [['Stop', './reads.sh'], ['PostToolUse', 'echo plain']],
    staying: [['PreToolUse', 'reads_transcript']] });
  const silent = brands.map((brand, index) => index === brands.length - 1 ? { ...brand, stopTranscript: undefined } : brand);
  assert.deepEqual(await plan(silent), { movable: [['PostToolUse', 'echo plain']],
    staying: [['Stop', 'reads_transcript'], ['PreToolUse', 'reads_transcript']] });
});

test('已在清单里的只删源不重复加，空组/时机/hooks键清掉，原清单权限照旧', async t => {
  const h = await fixture(t);
  const hooks = { Stop: [group('', command('already'))] };
  h.json(SETTINGS, source(hooks)); h.write(MANIFEST, JSON.stringify({ hooks }));
  fs.chmodSync(h.file(MANIFEST), 0o660);
  const before = originals(h);
  const planned = await preview(h);
  assert.deepEqual(planned.movable, []); assert.equal(planned.already.length, 1);
  const result = await move(h, planned.fingerprint);
  assert.equal(result.status, 200); assert.equal(result.body.already.length, 1);
  assert.deepEqual(result.body.backups.map(backup => backup.of), [SETTINGS]);
  assert.deepEqual(fs.readFileSync(h.file(MANIFEST)), before[MANIFEST].bytes);
  assert.equal(fs.statSync(h.file(MANIFEST)).mode & 0o7777, before[MANIFEST].mode);
  const kept = source(hooks); delete kept.hooks;
  assert.deepEqual(fs.readFileSync(h.file(SETTINGS)), encoded(kept));
  const again = await move(h, (await preview(h)).fingerprint);
  assert.equal(again.status, 409); assert.equal(again.body.code, 'nothing_to_move');
});
