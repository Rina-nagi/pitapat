const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const TOOL = path.join(ROOT, 'kit', 'tools', 'orphan-tests.py');
const { toolPython: PYTHON, spawnPath: PYTHON_PATH, flags: PYTHON_FLAGS, toolSkip: PYTHON_SKIP } = require('./system-python');
const { spawnSyncInShell, skip: SHELL_SKIP } = require('./agent-shell');

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-orphan-tests-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('orphan-tests：父进程 1 和一层孤儿 shell 都认得，只输出允许的五列', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  const probe = path.join(tmp, 'probe.py');
  fs.writeFileSync(probe, `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('orphan_tool', sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
rows = mod.parse_ps(sys.stdin.read())
print(json.dumps(mod.find_orphans(rows, 15, lambda pid: '?'), ensure_ascii=False))
`);
  const ps = [
    '100 1 20:00 55.5 /opt/node/bin/runtime --test test/a.test.js FAKE_KEY_SAMPLE=do-not-print',
    '200 1 30:00 0.0 /bin/sh -c wait',
    '201 200 25:00 1.5 /usr/local/bin/node --test test/b.test.ts MOUSECREW_TOKEN=do-not-print',
    '300 2 40:00 9.0 /usr/bin/node --test test/not-orphan.test.js',
    '400 1 05:00 9.0 /usr/bin/node --test test/too-young.test.js',
    '500 1 90:00 99.0 yes',
  ].join('\n');
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', probe, TOOL], {
    input: ps, encoding: 'utf8', env: { PATH: PYTHON_PATH },
  });
  assert.equal(out.status, 0, out.stderr);
  const rows = JSON.parse(out.stdout);
  assert.deepEqual(rows.map(row => row[0]), [100, 201]);
  assert.deepEqual(rows.map(row => row[3]), ['?', '?']);
  assert.deepEqual(rows.map(row => row[4]), ['test/a.test.js', '']);
  assert.doesNotMatch(out.stdout, /do-not-print|FAKE_KEY|MOUSECREW_TOKEN|yes/);
});

test('orphan-tests：lsof 不在时 cwd 是问号；没找到时说只认 node --test；help 可用', (t) => {
  if (process.platform === 'win32') return t.skip('lsof 和 ps 为 POSIX 工具');
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  const probe = path.join(tmp, 'cwd.py');
  fs.writeFileSync(probe, `
import importlib.util, sys
spec = importlib.util.spec_from_file_location('orphan_tool', sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
print(mod.cwd_of(99999999))
`);
  let out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', probe, TOOL], {
    encoding: 'utf8', env: { PATH: '/bin' },
  });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout.trim(), '?');

  out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TOOL, '--min', '1000000'], {
    encoding: 'utf8', env: { PATH: PYTHON_PATH },
  });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /只认 node --test/);
  out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TOOL, '--help'], {
    encoding: 'utf8', env: { PATH: PYTHON_PATH },
  });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /--brief/);
  assert.match(out.stdout, /分钟/);
  assert.match(out.stdout, /15/);
});

test('orphan-tests：Windows 从 Git Bash 启动并实际读取进程表', { skip: process.platform !== 'win32' || PYTHON_SKIP || SHELL_SKIP }, () => {
  const out = spawnSyncInShell(path.join(ROOT, 'bin', 'mousecrew-tool'), ['orphan-tests', '--min', '1000000'], {
    encoding: 'utf8', timeout: 60000,
    env: { PATH: PYTHON_PATH, SystemRoot: process.env.SystemRoot, LANG: 'en_US.UTF-8' },
  });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /只认 node --test/);
  const launcher = path.join(ROOT, 'bin', 'mousecrew-tool');
  const options = { encoding: 'utf8', timeout: 60000, env: { PATH: PYTHON_PATH, SystemRoot: process.env.SystemRoot } };
  const help = spawnSyncInShell(launcher, ['orphan-tests', '--help'], options);
  assert.equal(help.status, 0, help.stderr);
  const bad = spawnSyncInShell(launcher, ['orphan-tests', '--min', '-1'], options);
  assert.equal(bad.status, 2, bad.stdout + bad.stderr);
});

test('orphan-tests：Windows 读进程表失败不能报没有', { skip: process.platform !== 'win32' || PYTHON_SKIP }, () => {
  const probe = [
    'import os,runpy,sys',
    `sys.path.insert(0,${JSON.stringify(path.join(ROOT, 'kit', 'tools'))})`,
    'import lib.proctree',
    'def fail(): raise OSError("process table unavailable")',
    'lib.proctree.windows_processes=fail',
    `sys.argv=[${JSON.stringify(TOOL)},'--min','0']`,
    `runpy.run_path(${JSON.stringify(TOOL)},run_name='__main__')`,
  ].join('\n');
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', probe], {
    encoding: 'utf8', env: { PATH: PYTHON_PATH, SystemRoot: process.env.SystemRoot }, timeout: 30000,
  });
  assert.equal(out.status, 2, out.stdout + out.stderr);
  assert.match(out.stderr, /读取 Windows 进程表失败/);
  assert.doesNotMatch(out.stdout, /没有/);
});

test('orphan-tests：Windows 父号缺失或被更晚出生的进程占用才算孤儿', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const probe = `import importlib.util,json,sys\nspec=importlib.util.spec_from_file_location('orphan_tool',sys.argv[1])\nmod=importlib.util.module_from_spec(spec)\nspec.loader.exec_module(mod)\nprint(json.dumps(mod.windows_orphans(json.loads(sys.stdin.read()),0,5000)))`;
  const rows = [
    { pid: 11, parent: 50, birth: 1000, ticks: '10000', command: '"C:\\Program Files\\nodejs\\node.exe" --test "test/a.test.js"' },
    { pid: 12, parent: 51, birth: 1000, ticks: '10000', command: 'node.exe --test test/b.test.js' },
    { pid: 13, parent: 52, birth: 1000, ticks: '10000', command: 'node.exe --test test/owned.test.js' },
    { pid: 51, parent: 1, birth: 1000, ticks: '10001', command: '' },
    { pid: 52, parent: 1, birth: 500, ticks: '5000', command: '' },
  ];
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', probe, TOOL], {
    input: JSON.stringify(rows), encoding: 'utf8', env: { PATH: PYTHON_PATH },
  });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout).map(row => [row[0], row[2], row[3], row[4]]), [
    [11, null, '?', 'test/a.test.js'], [12, null, '?', 'test/b.test.js'],
  ]);
});

test('orphan-tests：test-run 现场目录里起了没收掉的进程也认，名额锁和排队那两个目录不算；现场目录名跟 test-run 自己的写法一致', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const runner = fs.readFileSync(path.join(ROOT, 'kit', 'tools', 'test-run.py'), 'utf8');
  const prefix = /^SCENE_PREFIX = '([^']+)'$/m.exec(runner)[1];
  const others = [.../^SCENE_OTHER_DIRS = \(([^)]*)\)$/m.exec(runner)[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
  assert.equal(others.length, 2);
  const scene = `/var/folders/x/T/${prefix}ab12_cd`;
  const ps = [
    `600 1 20:00 3.0 ${scene}/bin/fake-model --serve`,
    `601 1 20:00 0.0 /usr/local/bin/mousecrew-server run --data-dir ${scene}/tmp/site FAKE_KEY_SAMPLE=do-not-print`,
    `602 1 20:00 0.0 tail -f /tmp/${others[0]}/x.lock`,
    `603 1 20:00 0.0 sleep 9 /tmp/${others[1]}/queue-1.wait`,
    `604 77 20:00 0.0 ${scene}/bin/fake-model`,
    `605 1 05:00 0.0 ${scene}/bin/too-young`,
    `606 1 20:00 0.0 python3 worker.py --job job:${prefix}ab12_cd`,
    `607 1 20:00 0.0 python3 worker.py --label=${prefix}ab12_cd`,
    `608 1 20:00 0.0 python3 worker.py "${prefix}qq7"`,
    `609 1 20:00 0.0 python3 worker.py ${prefix}ws5`,
  ].join('\n');
  const win = [
    { pid: 21, parent: 60, birth: 1000, ticks: '10000', command: `"D:\\scratch\\${prefix}zz9\\bin\\fake.exe" --serve` },
    { pid: 22, parent: 60, birth: 1000, ticks: '10000', command: `cmd /c type D:\\scratch\\${others[1]}\\q.wait` },
    { pid: 23, parent: 60, birth: 1000, ticks: '10000', command: `worker.exe --job job:${prefix}zz9` },
    { pid: 24, parent: 60, birth: 1000, ticks: '10000', command: `worker.exe --label=${prefix}zz9` },
  ];
  const probe = `import importlib.util,json,sys\nspec=importlib.util.spec_from_file_location('orphan_tool',sys.argv[1])\nmod=importlib.util.module_from_spec(spec)\nspec.loader.exec_module(mod)\nd=json.loads(sys.stdin.read())\nprint(json.dumps([mod.find_orphans(mod.parse_ps(d['ps']),15,lambda pid:'?'),mod.windows_orphans(d['win'],0,5000)],ensure_ascii=False))`;
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', probe, TOOL], {
    input: JSON.stringify({ ps, win }), encoding: 'utf8', env: { PATH: PYTHON_PATH },
  });
  assert.equal(out.status, 0, out.stderr);
  const [posix, windows] = JSON.parse(out.stdout);
  assert.deepEqual(posix.map(row => [row[0], row[4]]), [
    [600, `现场留下的：${prefix}ab12_cd`], [601, `现场留下的：${prefix}ab12_cd`],
    [608, `现场留下的：${prefix}qq7`], [609, `现场留下的：${prefix}ws5`],
  ]);
  assert.deepEqual(windows.map(row => [row[0], row[4]]), [[21, `现场留下的：${prefix}zz9`]]);
  assert.doesNotMatch(out.stdout, /do-not-print|FAKE_KEY/);
});
