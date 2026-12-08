const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { toolPython: PYTHON, spawnPath: PYTHON_PATH, flags: PYTHON_FLAGS, toolSkip: PYTHON_SKIP } = require('./system-python');
const { TEST_RUN, waitFor, makeScene, gatedRun, startedPids, releaseAll, entriesOf } = require('./tool-test-run-yield-helpers');
const BASE_ENV = { PATH: PYTHON_PATH, LANG: 'en_US.UTF-8' };

// 「排队先挂号」的强收 / TERM / 报告三态，从 tool-test-run-yield-slots.test.js 拆出来：
// Windows 测试机一份文件 90 秒上限，挤一份里跑不完。

test('排队先挂号：让着的号被强收（kill -9 / Windows 强收），同命令后面的号照接', { timeout: 60_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const scene = makeScene(t, 2, BASE_ENV);
  const x1 = gatedRun(t, scene, 0);
  await waitFor(() => startedPids(scene.repos[0]).length === 1, '占名额的没起来');
  const x2 = gatedRun(t, scene, 0);
  await waitFor(() => x2.output.includes('同项目同命令'), '让着的那份没报等同命令');
  const x3 = gatedRun(t, scene, 0);
  await waitFor(() => x3.output.includes('同项目同命令') || x3.output.includes('排队（'),
    '后面的号没排上：' + x3.output);
  x2.child.kill('SIGKILL');
  const [, x2Signal] = await x2.closed;
  if (process.platform !== 'win32') assert.equal(x2Signal, 'SIGKILL');
  releaseAll(scene.repos[0]);
  await waitFor(() => startedPids(scene.repos[0]).length === 2,
    '让着的死了以后，后面的号没接上：' + x3.output);
  releaseAll(scene.repos[0]);
  const codes = (await Promise.all([x1, x3].map(run => run.closed))).map(([code]) => code);
  assert.deepEqual(codes, [0, 0]);
});

test('排队先挂号：让着的时候收 TERM，撤号照原信号退、后面的号接上', { skip: process.platform === 'win32', timeout: 60_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const scene = makeScene(t, 2, BASE_ENV);
  const x1 = gatedRun(t, scene, 0);
  await waitFor(() => startedPids(scene.repos[0]).length === 1, '占名额的没起来');
  const x2 = gatedRun(t, scene, 0);
  await waitFor(() => x2.output.includes('同项目同命令'), '让着的那份没报等同命令');
  x2.child.kill('SIGTERM');
  const [, signal] = await x2.closed;
  assert.equal(signal, 'SIGTERM', x2.output);
  await waitFor(() => entriesOf(scene).length === 0,
    'TERM 掉的让号没撤净：' + entriesOf(scene).join(' '));
  const x3 = gatedRun(t, scene, 0);
  releaseAll(scene.repos[0]);
  await waitFor(() => startedPids(scene.repos[0]).length === 2,
    'TERM 撤号以后后面的号没接上：' + x3.output);
  releaseAll(scene.repos[0]);
  const codes = (await Promise.all([x1, x3].map(run => run.closed))).map(([code]) => code);
  assert.deepEqual(codes, [0, 0]);
});

test('排队先挂号：让着的号报在等同命令、不占名额那行', { timeout: 60_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const scene = makeScene(t, 2, BASE_ENV);
  const x1 = gatedRun(t, scene, 0);
  await waitFor(() => startedPids(scene.repos[0]).length === 1, '占名额的没起来');
  const x2 = gatedRun(t, scene, 0);
  await waitFor(() => x2.output.includes('同项目同命令'), '让着的那份没报等同命令：' + x2.output);
  assert.doesNotMatch(x2.output, /排队（整台机器/, '让着的号照名额那行的样子报了');
  assert.match(x2.output, /排队（/, '排队那行的形状认不出来了');
  releaseAll(scene.repos[0]);
  await waitFor(() => startedPids(scene.repos[0]).length === 2, 'X1 退完 X2 没接上');
  releaseAll(scene.repos[0]);
  await x2.closed;
  await x1.closed;
});

test('排队先挂号：等同命令也每满一段报一次谁在占', { skip: process.platform === 'win32', timeout: 60_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const scene = makeScene(t, 1, BASE_ENV);
  const holdCmd = 'import os,time\nopen("started","w").write("1")\nwhile not os.path.exists("release"): time.sleep(0.01)';
  const x1 = spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--', PYTHON, '-c', holdCmd], {
    cwd: scene.repos[0], env: scene.env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const x1Closed = once(x1, 'close');
  scene.processes.push({ child: x1, repo: scene.repos[0], closed: x1Closed });
  await waitFor(() => fs.existsSync(path.join(scene.repos[0], 'started')), '占名额的没起来');

  const probe = [
    'import importlib.util,sys',
    `spec=importlib.util.spec_from_file_location("test_run_tool",${JSON.stringify(TEST_RUN)})`,
    'mod=importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'mod.LOCK_TRY_SECONDS=0.05',
    'mod.LOCK_REPORT_SECONDS=0.3',
    `sys.argv=["test-run","--",${JSON.stringify(PYTHON)},"-c",${JSON.stringify(holdCmd)}]`,
    'raise SystemExit(mod.main())',
  ].join(';');
  const waiter = spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', probe], {
    cwd: scene.repos[0], env: scene.env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  waiter.stdout.on('data', chunk => { out += chunk; });
  waiter.stderr.on('data', chunk => { out += chunk; });
  const waiterClosed = once(waiter, 'close');
  scene.processes.push({ child: waiter, repo: scene.repos[0], closed: waiterClosed });

  await waitFor(() => (out.match(/还在排（同项目同命令/g) || []).length >= 2,
    '等同命令没按段再报：' + out);
  assert.match(out, /排队（同项目同命令/);
  fs.writeFileSync(path.join(scene.repos[0], 'release'), 'release');
  const [code] = await waiterClosed;
  assert.equal(code, 0, out);
  await x1Closed;
});
