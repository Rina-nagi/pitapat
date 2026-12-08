const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { toolPython: python, spawnPath, flags, toolSkip: pythonSkip } = require('./system-python');
const { spawnSyncInShell, skip: shellSkip } = require('./agent-shell');

const ROOT = path.resolve(__dirname, '..');
const TOOL = path.join(ROOT, 'bin', 'mousecrew-tool');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-command-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function envFor(dir) {
  return { PATH: spawnPath, SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir,
    APPDATA: dir, LOCALAPPDATA: dir, TEMP: dir, TMP: dir, MOUSECREW_TEST_RUN_SLOT_DIR: path.join(dir, 'slots') };
}

test('批处理危险字符逐个拒绝，空格不拒绝', (t) => {
  if (pythonSkip) return t.skip(pythonSkip);
  const source = [
    'import json,sys',
    `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'kit', 'tools'))})`,
    'from lib.windows_command import unsafe_batch_argument',
    'print(json.dumps([unsafe_batch_argument(["safe", c]) for c in json.loads(sys.stdin.read())]))',
  ].join('\n');
  const chars = ['&', '|', '<', '>', '^', '%', '!', '"', '(', ')', '\r', '\n', ' '];
  const out = spawnSync(python, [...flags, '-B', '-E', '-c', source], {
    input: JSON.stringify(chars), encoding: 'utf8', env: { PATH: spawnPath },
  });
  assert.equal(out.status, 0, out.stderr);
  const found = JSON.parse(out.stdout);
  for (let i = 0; i < chars.length - 1; i += 1) assert.deepEqual(found[i], [1, chars[i]], `character ${JSON.stringify(chars[i])}`);
  assert.equal(found.at(-1), null, 'spaces are allowed');
});

test('批处理路径危险字符逐个拒绝，仅带空格的括号路径可用', (t) => {
  if (pythonSkip) return t.skip(pythonSkip);
  const source = [
    'import json,sys',
    `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'kit', 'tools'))})`,
    'from lib.windows_command import unsafe_batch_path',
    'paths=json.loads(sys.stdin.read())',
    'print(json.dumps([unsafe_batch_path(p) for p in paths]))',
  ].join('\n');
  const chars = ['&', '|', '<', '>', '^', '%', '!', '"', '(', ')', '\r', '\n'];
  const paths = [...chars.map(char => `dir${char}name/tool.cmd`), 'Program Files (x86)/tool.cmd', 'dir name/tool.cmd'];
  const out = spawnSync(python, [...flags, '-B', '-E', '-c', source], {
    input: JSON.stringify(paths), encoding: 'utf8', env: { PATH: spawnPath },
  });
  assert.equal(out.status, 0, out.stderr);
  const found = JSON.parse(out.stdout);
  for (let i = 0; i < chars.length; i += 1) assert.equal(found[i], chars[i], `path character ${JSON.stringify(chars[i])}`);
  assert.equal(found.at(-2), null, 'a parenthesized path with spaces is allowed');
  assert.equal(found.at(-1), null, 'a path with spaces is allowed');
});

test('命令解析按 PATH 和 PATHEXT 找批处理，原生程序的相同参数不拦', (t) => {
  if (pythonSkip) return t.skip(pythonSkip);
  const dir = fixture(t);
  fs.writeFileSync(path.join(dir, 'probe.cmd'), 'batch');
  fs.writeFileSync(path.join(dir, 'native.exe'), 'native');
  const code = [
    'import json,os,sys',
    `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'kit', 'tools'))})`,
    'from lib.windows_command import prepare_windows_command',
    'from lib.contractlib import ToolError',
    'e={"PATH":sys.argv[1],"PATHEXT":".EXE;.CMD"}',
    'r=[]',
    'for cmd in (["probe", "two words"], ["probe", "alpha&ver"], ["native", "alpha&ver"]):',
    '  try: r.append(prepare_windows_command(cmd,e))',
    '  except ToolError: r.append("rejected")',
    'print(json.dumps(r))',
  ].join('\n');
  const out = spawnSync(python, [...flags, '-B', '-E', '-c', code, dir], { encoding: 'utf8', env: { PATH: spawnPath } });
  assert.equal(out.status, 0, out.stderr);
  const results = JSON.parse(out.stdout);
  assert.deepEqual(results[0], [path.join(dir, 'probe.cmd'), 'two words']);
  assert.equal(results[1], 'rejected');
  assert.deepEqual(results[2], [path.join(dir, 'native.exe'), 'alpha&ver']);
});

test('Windows 三工具拒绝危险批处理参数且不启动它', { skip: process.platform !== 'win32' || pythonSkip || shellSkip, timeout: 90000 }, (t) => {
  const dir = fixture(t);
  const marker = path.join(dir, 'ran.txt');
  const batch = path.join(dir, 'sample.cmd');
  fs.writeFileSync(batch, `@echo off\r\necho ran > "${marker}"\r\n`);
  const target = path.join(dir, 'target.txt');
  fs.writeFileSync(target, 'alpha\n');
  const calls = [
    ['timeout', '5', batch, 'alpha&ver'],
    ['test-run', '--', batch, 'alpha&ver'],
    ['mutate', target, '--from', 'alpha', '--to', 'changed', '--', batch, 'alpha&ver'],
  ];
  for (const args of calls) {
    const result = spawnSyncInShell(TOOL, args, { cwd: dir, env: envFor(dir), encoding: 'utf8', timeout: 60000 });
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /第 1 个参数.*&/);
    assert.doesNotMatch(result.stdout + result.stderr, /Microsoft Windows \[Version/);
    assert.equal(fs.existsSync(marker), false, 'batch file was started');
    assert.equal(fs.readFileSync(target, 'utf8'), 'alpha\n');
    assert.equal(fs.existsSync(path.join(dir, '.cache', 'mousecrew-mutate')), false);
  }
});

test('Windows 批处理路径：带空格括号可运行，无空格括号拒绝', { skip: process.platform !== 'win32' || pythonSkip || shellSkip, timeout: 60000 }, (t) => {
  const dir = fixture(t);
  const safe = path.join(dir, 'Program Files (x86)');
  const unsafe = path.join(dir, 'only(parentheses)');
  fs.mkdirSync(safe);
  fs.mkdirSync(unsafe);
  for (const target of [safe, unsafe]) fs.writeFileSync(path.join(target, 'args.cmd'), '@echo off\r\necho ARG=[%~1]\r\n');
  const opts = { cwd: dir, env: envFor(dir), encoding: 'utf8', timeout: 25000 };
  const pass = spawnSyncInShell(TOOL, ['timeout', '10', path.join(safe, 'args.cmd'), 'two words'], opts);
  assert.equal(pass.status, 0, pass.stdout + pass.stderr);
  assert.match(pass.stdout, /ARG=\[two words\]/);
  const blocked = spawnSyncInShell(TOOL, ['timeout', '10', path.join(unsafe, 'args.cmd'), 'two words'], opts);
  assert.equal(blocked.status, 2, blocked.stdout + blocked.stderr);
  assert.match(blocked.stderr, /命令路径.*[()]/);
  assert.doesNotMatch(blocked.stdout, /ARG=/);
});

test('Windows 原生程序收到的特殊字符参数不变', { skip: process.platform !== 'win32' || pythonSkip || shellSkip, timeout: 60000 }, (t) => {
  const dir = fixture(t);
  const script = path.join(dir, 'args.js');
  fs.writeFileSync(script, 'console.log("ARGPROOF=" + JSON.stringify(process.argv.slice(2)))\n');
  const expected = ['alpha&ver', 'two words', 'quote"inside', 'back\\\\slash'];
  const result = spawnSyncInShell(TOOL, ['timeout', '10', process.execPath, script, ...expected], {
    cwd: dir, env: envFor(dir), encoding: 'utf8', timeout: 55000,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const line = result.stdout.split('\n').find(value => value.startsWith('ARGPROOF='));
  assert.ok(line, result.stdout);
  assert.deepEqual(JSON.parse(line.slice('ARGPROOF='.length)), expected);
});

test('Windows npm.cmd 将带空格的参数原样传给 Node', { skip: process.platform !== 'win32' || pythonSkip || shellSkip, timeout: 90000 }, (t) => {
  const dir = fixture(t);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ private: true, scripts: { test: 'node proof.js' } }));
  fs.writeFileSync(path.join(dir, 'proof.js'), 'console.log("ARGPROOF=" + JSON.stringify(process.argv.slice(2)))\n');
  const result = spawnSyncInShell(TOOL, ['test-run', '--', 'npm', 'test', '--', 'two words'], {
    cwd: dir, env: envFor(dir), encoding: 'utf8', timeout: 85000,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /ARGPROOF=\["two words"\]/);
});
