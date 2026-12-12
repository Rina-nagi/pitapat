const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnPath: PYTHON_PATH, toolSkip: PYTHON_SKIP } = require('./system-python');
const { spawnSyncInShell, skip: SHELL_SKIP } = require('./agent-shell');
const { tmpdir } = require('./tool-test-run-windows-helpers');
const ROOT = path.resolve(__dirname, '..');
const TOOL = path.join(ROOT, 'bin', 'mousecrew-tool');
const PRIVATE_FILES = path.join(ROOT, 'kit', 'core', 'private-file', 'getWindowsPrivateFiles.js');

test('test-run：Windows 现场的 TEMP 和 HOME 里普通写出的文件过得了产品的私密检查', { skip: process.platform !== 'win32' || PYTHON_SKIP || SHELL_SKIP, timeout: 90_000 }, (t) => {
  const dir = tmpdir(t);
  const env = { PATH: PYTHON_PATH, SystemRoot: process.env.SystemRoot, USERPROFILE: dir, HOME: dir,
    APPDATA: dir, LOCALAPPDATA: dir, TEMP: dir, TMP: dir, MOUSECREW_TEST_RUN_SLOT_DIR: path.join(dir, 'slots') };
  const script = [
    'const fs=require("node:fs"),path=require("node:path");',
    `const files=require(${JSON.stringify(PRIVATE_FILES)})();`,
    'const result={};',
    'for(const [name,where] of [["TEMP",process.env.TEMP],["HOME",process.env.HOME]]){',
    '  const file=path.join(where,"scene-private-probe.json");',
    '  fs.writeFileSync(file,"{}");',
    '  try{files.assert(file);result[name]={where,ok:true};}',
    '  catch(error){result[name]={where,ok:false,error:error.code||error.message};}',
    '}',
    'console.log("SCENE-PRIVATE="+JSON.stringify(result));',
  ].join('\n');
  const run = spawnSyncInShell(TOOL, ['test-run', '--', process.execPath, '-e', script], {
    cwd: dir, env, encoding: 'utf8', timeout: 85000,
  });
  const line = run.stdout.split(/\r?\n/).find(item => item.startsWith('SCENE-PRIVATE='));
  assert.ok(line, run.stdout + run.stderr);
  const result = JSON.parse(line.slice('SCENE-PRIVATE='.length));
  for (const name of ['TEMP', 'HOME']) {
    assert.match(result[name].where, /mousecrew-test-run-/i, `${name} was not in the test scene`);
    assert.deepEqual(result[name], { where: result[name].where, ok: true }, `${name}: ${run.stdout}`);
  }
  assert.equal(run.status, 0, run.stdout + run.stderr);
});


test('test-run：Windows 带 --real-home 不设现场权限，PowerShell 找不到也照样起命令', { skip: process.platform !== 'win32' || PYTHON_SKIP || SHELL_SKIP, timeout: 90_000 }, (t) => {
  const dir = tmpdir(t);
  const env = { PATH: PYTHON_PATH, SystemRoot: path.join(dir, 'no-windows'), USERPROFILE: dir, HOME: dir,
    APPDATA: dir, LOCALAPPDATA: dir, TEMP: dir, TMP: dir, MOUSECREW_TEST_RUN_SLOT_DIR: path.join(dir, 'slots') };
  const runWith = flags => spawnSyncInShell(TOOL, ['test-run', ...flags, '--env', `SystemRoot=${process.env.SystemRoot}`,
    '--', process.execPath, '-e', 'console.log("SCENE-COMMAND-RAN")'], {
    cwd: dir, env, encoding: 'utf8', timeout: 40000,
  });
  const fake = runWith([]);
  assert.notEqual(fake.status, 0, fake.stdout + fake.stderr);
  assert.match(fake.stderr, /PowerShell/, fake.stdout + fake.stderr);
  assert.doesNotMatch(fake.stdout, /SCENE-COMMAND-RAN/);
  const real = runWith(['--real-home']);
  assert.match(real.stdout, /SCENE-COMMAND-RAN/, real.stdout + real.stderr);
  assert.equal(real.status, 0, real.stdout + real.stderr);
});
