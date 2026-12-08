const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');

const ROOT = path.resolve(__dirname, '..');
const TEST_RUN = path.join(ROOT, 'kit', 'tools', 'test-run.py');
const { toolPython: PYTHON, flags: PYTHON_FLAGS, toolSkip: PYTHON_SKIP } = require('./system-python');
const { tmpdir, removeTree, waitFor, envFor } = require('./tool-test-run-windows-helpers');

const WARNING = '⚠️ 起跑前的守门命令没跑成';

function setup(t, removeNow = true) {
  const tmp = tmpdir(t, 'tool-test-run-gate-', false);
  if (removeNow) t.after(() => removeTree(tmp));
  const work = path.join(tmp, 'work');
  fs.mkdirSync(work);
  return { tmp, work, env: envFor(tmp) };
}

function writeGate(tmp, lines) {
  fs.mkdirSync(path.join(tmp, 'mousecrew'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'mousecrew', 'test-run-gate.txt'), lines.join('\n') + '\n');
}

function gateScript(tmp, body) {
  const file = path.join(tmp, 'gate.py');
  fs.writeFileSync(file, ['import json,os,sys,time', ...body].join('\n') + '\n');
  return [PYTHON, ...PYTHON_FLAGS, file];
}

function commandCode(lines) {
  return ['import os,sys', ...lines].join('\n');
}

function runTool(work, env, args) {
  return spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, ...args], { cwd: work, env, encoding: 'utf8' });
}

function logText(out) {
  const line = out.stdout.split('\n').find(text => text.startsWith('▶ 日志：'));
  assert.ok(line, out.stdout + out.stderr);
  return fs.readFileSync(line.slice('▶ 日志：'.length).trim(), 'utf8');
}

test('test-run 守门：没有配置文件、只有空行和注释时一个字不多打', async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { tmp, work, env } = setup(t);
  const args = ['--', PYTHON, ...PYTHON_FLAGS, '-c', 'print("ran")'];
  const bare = runTool(work, env, args);
  assert.equal(bare.status, 0, bare.stdout + bare.stderr);
  writeGate(tmp, ['', '# 先空着', '   ']);
  const commented = runTool(work, env, args);
  assert.equal(commented.status, 0, commented.stdout + commented.stderr);
  for (const out of [bare, commented]) {
    assert.match(out.stdout, /ran/);
    assert.ok(!out.stdout.includes('守门') && !out.stderr.includes('守门'), out.stdout + out.stderr);
  }
});

test('test-run 守门：先起守门、带 --pid 和要跑的命令、在调用处，它的字进窗口不进日志', async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { tmp, work, env } = setup(t);
  const record = path.join(tmp, 'gate.json');
  const ran = path.join(tmp, 'ran.json');
  writeGate(tmp, ['# 取证台', ...gateScript(tmp, [
    `json.dump({'argv': sys.argv[1:], 'cwd': os.getcwd()}, open(${JSON.stringify(record)}, 'w'))`,
    'print("GATE-SAYS-HI", flush=True)',
  ])]);
  const code = commandCode([
    `import json; json.dump({'gate_first': os.path.exists(${JSON.stringify(record)}), 'ppid': os.getppid()}, open(${JSON.stringify(ran)}, 'w'))`,
  ]);
  const out = runTool(work, env, ['--', PYTHON, ...PYTHON_FLAGS, '-c', code]);
  assert.equal(out.status, 0, out.stdout + out.stderr);
  const gate = JSON.parse(fs.readFileSync(record, 'utf8'));
  const command = JSON.parse(fs.readFileSync(ran, 'utf8'));
  assert.equal(command.gate_first, true);
  assert.equal(gate.argv[0], '--pid');
  assert.match(gate.argv[1], /^[1-9]\d*$/);
  if (process.platform !== 'win32') assert.equal(Number(gate.argv[1]), command.ppid);
  const [dash, program, ...rest] = gate.argv.slice(2);
  assert.equal(dash, '--');
  if (process.platform === 'win32') {
    assert.ok(path.win32.isAbsolute(program), program);
    const bare = name => path.win32.basename(name).toLowerCase().replace(/\.exe$/, '');
    assert.equal(bare(program), bare(PYTHON));
  } else {
    assert.equal(program, PYTHON);
  }
  assert.deepEqual(rest, [...PYTHON_FLAGS, '-c', code]);
  assert.equal(fs.realpathSync(gate.cwd), fs.realpathSync(work));
  assert.match(out.stdout, /GATE-SAYS-HI/);
  assert.ok(!logText(out).includes('GATE-SAYS-HI'));
  assert.ok(!out.stdout.includes(WARNING), out.stdout);
});

test('test-run 守门：守门在等时不占同项目同命令锁，同命令的另一份先跑完', { timeout: 30_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { tmp, work, env } = setup(t, false);
  const first = path.join(tmp, 'first-at-gate');
  const release = path.join(tmp, 'release');
  writeGate(tmp, gateScript(tmp, [
    `if not os.path.exists(${JSON.stringify(first)}):`,
    `    open(${JSON.stringify(first)}, 'w').close()`,
    `    while not os.path.exists(${JSON.stringify(release)}): time.sleep(0.02)`,
  ]));
  const code = commandCode([`open(os.path.join(${JSON.stringify(tmp)}, os.environ['WHO']), 'w').close()`]);
  const start = who => {
    const child = spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--env', `WHO=${who}`, '--', PYTHON, ...PYTHON_FLAGS, '-c', code],
      { cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    child.stdout.on('data', chunk => { text += chunk; });
    child.stderr.on('data', chunk => { text += chunk; });
    return { child, closed: once(child, 'close').then(([status]) => status), text: () => text };
  };
  const a = start('a');
  t.after(async () => {
    fs.writeFileSync(release, 'release');
    await a.closed;
    await removeTree(tmp);
  });
  await waitFor(() => fs.existsSync(first), '第一份的守门没起', 400);
  const b = start('b');
  await waitFor(() => b.child.exitCode !== null || b.text().includes('同项目同命令'), '第二份既没跑完也没排队', 1000);
  assert.ok(!b.text().includes('同项目同命令'), '第一份在守门口等着时占了同命令锁：' + b.text());
  assert.equal(await b.closed, 0, b.text());
  assert.ok(fs.existsSync(path.join(tmp, 'b')), b.text());
  assert.ok(!fs.existsSync(path.join(tmp, 'a')), '第一份没等守门就跑了');
  fs.writeFileSync(release, 'release');
  assert.equal(await a.closed, 0, a.text());
  assert.ok(fs.existsSync(path.join(tmp, 'a')), a.text());
});

test('test-run 守门：守门退非 0、程序不在、参数带空字节都打一行警告，命令照跑、退出码是命令的', async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { tmp, work, env } = setup(t);
  const args = ['--', PYTHON, ...PYTHON_FLAGS, '-c', 'import sys; print("ran"); sys.exit(4)'];
  writeGate(tmp, gateScript(tmp, ['sys.exit(3)']));
  const failed = runTool(work, env, args);
  assert.equal(failed.status, 4, failed.stdout + failed.stderr);
  assert.match(failed.stdout, /ran/);
  assert.ok(failed.stdout.includes(`${WARNING}（退 3），这回没等它就接着跑：`), failed.stdout);
  writeGate(tmp, [path.join(tmp, 'no-such-gate')]);
  const missing = runTool(work, env, args);
  assert.equal(missing.status, 4, missing.stdout + missing.stderr);
  assert.match(missing.stdout, /ran/);
  assert.ok(missing.stdout.includes(`${WARNING}（起不来：`), missing.stdout);
  writeGate(tmp, [PYTHON, '-c', 'import sys; sys.exit(3)', 'bad\0argument']);
  const nul = runTool(work, env, args);
  assert.equal(nul.status, 4, nul.stdout + nul.stderr);
  assert.match(nul.stdout, /ran/);
  assert.ok(nul.stdout.includes(`${WARNING}（起不来：`), nul.stdout);
});

test('test-run 守门：等守门的时间不算进 --secs', { timeout: 30_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { tmp, work, env } = setup(t);
  const gateDone = path.join(tmp, 'gate-done');
  const termAt = path.join(tmp, 'term-at');
  writeGate(tmp, gateScript(tmp, ['time.sleep(1)', `open(${JSON.stringify(gateDone)}, 'w').write(repr(time.time()))`]));
  const code = commandCode([
    'import signal,time',
    'def term(*_):',
    `    with open(${JSON.stringify(termAt)}, 'w') as handle: handle.write(repr(time.time()))`,
    '    os._exit(0)',
    'signal.signal(signal.SIGTERM, term)',
    'time.sleep(60)',
  ]);
  const out = runTool(work, env, ['--secs', '2', '--', PYTHON, ...PYTHON_FLAGS, '-c', code]);
  const back = Date.now() / 1000;
  assert.equal(out.status, 124, out.stdout + out.stderr);
  assert.match(out.stderr, /到了 2 秒，收掉 \d+ 个进程/);
  // 命令要等守门退了才起，从守门收尾量到命令收到 TERM 不会短于 --secs，负载只会让它更长；
  // 不量到 test-run 回来，是因为收进程、收尾的时间会把少给的那一截盖住。
  // 命令没装上 TERM 处理就被收，或这一系统收进程不发 TERM（Windows）时，只好量到 test-run 回来，也只会更长。
  const killed = fs.existsSync(termAt) ? Number(fs.readFileSync(termAt, 'utf8')) : back;
  const given = (killed - Number(fs.readFileSync(gateDone, 'utf8'))) * 1000;
  assert.ok(given >= 2000, `守门收尾以后命令只拿到 ${Math.round(given)} 毫秒`);
  assert.ok(!out.stdout.includes(WARNING), out.stdout);
});
