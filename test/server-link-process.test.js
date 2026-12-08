const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, backend } = require('./server-link-fixture.cjs');
const { cli } = require('./server-link-process.cjs');

function assertSafe(output, rig) {
  const text = output.stdout + output.stderr;
  for (const secret of [rig.code, 'c'.repeat(24), 'local-private-backend-token', 'second-line-private-code']) {
    assert.ok(!text.includes(secret), 'CLI output exposed private input');
  }
}

test('production CLI accepts only first stdin line and does not seed workspaces', async t => {
  const rig = setup(t);
  const online = await backend(t, rig);
  if (process.platform === 'win32') {
    const WindowsPrivateFiles = require('../kit/core/private-file/WindowsPrivateFiles');
    new WindowsPrivateFiles().protectFile(rig.tokenFile);
  }
  assert.throws(() => assertSafe({ stdout: rig.code, stderr: '' }, rig), /private input/);
  const output = await cli(rig.root, ['link', 'join', '--data-dir', rig.dataDir, '--name', 'stdin-member'],
    rig.code + '\nsecond-line-private-code\n');
  assert.equal(output.code, 0);
  assert.match(output.stdout, /\[manual_restart\].*停掉再起/);
  assert.equal(output.stderr, '');
  assert.deepEqual(online.calls[0].body, { linkCode: rig.code, name: 'stdin-member' });
  assert.ok(!fs.existsSync(path.join(rig.root, 'mousecrew')));
  assertSafe(output, rig);
});

test('production CLI rejects argv codes without echoing them and ignores environment codes', async t => {
  const rig = setup(t);
  const online = await backend(t, rig);
  const argv = await cli(rig.root, ['link', 'join', '--data-dir', rig.dataDir, rig.code], '');
  assert.equal(argv.code, 1);
  assert.match(argv.stderr, /命令用不了/);
  assertSafe(argv, rig);
  const env = await cli(rig.root, ['link', 'join', '--data-dir', rig.dataDir], '',
    { extraEnv: { MOUSECREW_LINK_CODE: rig.code, LINK_CODE: rig.code } });
  assert.equal(env.code, 10);
  assert.match(env.stdout, /\[invalid_code\]/);
  assertSafe(env, rig);
  assert.equal(online.calls.length, 0);
});

test('production CLI link status and join never load node:sqlite, which Node 22 announces on stderr', async t => {
  const rig = setup(t);
  await backend(t, rig);
  const seen = path.join(rig.root, 'sqlite-loads.log');
  const probe = path.join(rig.root, 'sqlite-probe.cjs');
  fs.writeFileSync(probe, [
    "const Module = require('node:module');",
    "const fs = require('node:fs');",
    'const load = Module._load;',
    'Module._load = function (request) {',
    `  if (request === 'node:sqlite') fs.appendFileSync(${JSON.stringify(seen)}, new Error(request).stack + '\\n');`,
    '  return load.apply(this, arguments);',
    '};',
  ].join('\n'));
  const nodeArgs = ['--require', probe];
  const loadsSqlite = path.join(rig.root, 'loads-sqlite.cjs');
  fs.writeFileSync(loadsSqlite, "require('node:sqlite');\n");
  assert.equal((await cli(rig.root, [], '', { entry: loadsSqlite, nodeArgs })).code, 0);
  assert.match(fs.readFileSync(seen, 'utf8'), /node:sqlite/, 'the probe sees a node:sqlite load');
  fs.rmSync(seen);

  const status = await cli(rig.root, ['link', 'status', '--data-dir', rig.dataDir], '', { nodeArgs });
  assert.equal(status.code, 0);
  const join = await cli(rig.root, ['link', 'join', '--data-dir', rig.dataDir, '--name', 'sqlite-free'],
    rig.code + '\n', { nodeArgs });
  assert.equal(join.code, 0);
  assert.equal(fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8') : '', '', 'the link CLI loaded node:sqlite');
});
