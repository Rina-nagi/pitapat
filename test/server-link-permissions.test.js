const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { writeRuntime } = require('../src/lib/server-runtime');
const { setup, backend, invoke } = require('./server-link-fixture.cjs');
const { cli } = require('./server-link-process.cjs');

function snapshot(root) {
  return fs.readdirSync(root, { recursive: true }).sort().filter(name => fs.statSync(path.join(root, name)).isFile())
    .map(name => [name, fs.readFileSync(path.join(root, name))]);
}

function originalBytes(rig) {
  const before = snapshot(rig.root);
  const file = path.join(rig.dataDir, 'config.json');
  const content = fs.readFileSync(file);
  fs.appendFileSync(file, '\n');
  assert.notDeepEqual(snapshot(rig.root), before, 'the snapshot detects an existing file changing by one byte');
  fs.writeFileSync(file, content);
  assert.deepEqual(snapshot(rig.root), before);
  return before;
}

function assertSafe(output, rig) {
  for (const value of [rig.root, rig.code, 'local-private-backend-token', 'EACCES', 'EPERM', '[unreachable]']) {
    assert.ok(!output.includes(value), 'local refusal exposed private input or the remote fallback');
  }
}

function denied(action) {
  try { action(); return false; }
  catch (error) {
    if (error.code === 'EACCES' || error.code === 'EPERM') return true;
    throw error;
  }
}

for (const [link, target] of [['status', 'record'], ['join', 'record'], ['join', 'directory']]) {
  test(`production CLI ${link}: inaccessible local ${target} is not a remote connection failure`, async t => {
    const rig = setup(t);
    const file = target === 'record' ? path.join(rig.dataDir, 'server.json') : rig.dataDir;
    if (target === 'record') writeRuntime(rig.dataDir, { pid: 0 });
    const control = await cli(rig.root, ['link', 'status', '--data-dir', rig.dataDir], '');
    assert.equal(control.code, 0);
    assert.match(control.stdout, /\[unlinked\]/);
    const before = originalBytes(rig);
    assert.throws(() => assertSafe(rig.root, rig), /exposed/);
    const probe = path.join(rig.dataDir, 'permission-probe');
    let output;
    try {
      fs.chmodSync(file, target === 'record' ? 0o000 : 0o500);
      const blocked = target === 'record' ? denied(() => fs.readFileSync(file))
        : denied(() => fs.writeFileSync(probe, 'probe', { flag: 'wx' }));
      if (!blocked) return t.skip('chmod does not deny this operation for the current platform/account');
      output = await cli(rig.root, ['link', link, '--data-dir', rig.dataDir], rig.code + '\n');
    } finally {
      fs.chmodSync(file, target === 'record' ? 0o600 : 0o700);
      if (fs.existsSync(probe)) fs.unlinkSync(probe);
    }
    assert.deepEqual(snapshot(rig.root), before, 'failed local access must not change any file bytes or names');
    assert.equal(output.code, 49, 'local runtime access must have its own process exit');
    assert.match(output.stdout, target === 'record' ? /登记文件.*什么都没改/ : /启动锁.*什么都没改/);
    assert.match(output.stdout, /\[runtime_unavailable\]/);
    assert.equal(output.stderr, '');
    assertSafe(output.stdout + output.stderr, rig);
  });
}

test('runtime record becomes unreadable after restart: report saved state rather than claiming no changes', async t => {
  const rig = setup(t);
  await backend(t, rig);
  const file = path.join(rig.dataDir, 'server.json');
  let blocked;
  try {
    fs.chmodSync(file, 0o000);
    blocked = denied(() => fs.readFileSync(file));
  } finally { fs.chmodSync(file, 0o600); }
  if (!blocked) return t.skip('chmod does not deny record reads for the current platform/account');
  let response;
  try {
    response = await invoke(rig, 'join', rig.code, { runningPid: async () => process.pid,
      restart: async () => { fs.chmodSync(file, 0o000); return { ok: true, lines: [] }; } });
  } finally { fs.chmodSync(file, 0o600); }
  assert.equal(response.exitCode, 49);
  const output = response.lines.join('\n');
  assert.match(output, /已关联、文件已写好.*登记文件.*不明/);
  assert.ok(!output.includes('什么都没改'));
  assertSafe(output, rig);
});
