const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnPath: PYTHON_PATH, toolSkip: PYTHON_SKIP } = require('./system-python');
const { waitFor, makeScene, gatedRun, startedPids, releaseAll, entriesOf, entriesFor } = require('./tool-test-run-yield-helpers');
const BASE_ENV = { PATH: PYTHON_PATH, LANG: 'en_US.UTF-8' };

// 先挂号的排队：到了就在名额队里挂号，同命令被占的号让着、不占名额，名额归后面的号。
// 「让」要一个空名额才摆得出来：同命令那份占一个名额的场景，先到者报「同项目同命令」；
// 两个名额都占满时先到者报「排队（整台机器」——按号先后那格靠它等到确证已挂号。
// 断言全走文件和输出文字，不看墙钟先后。
// 这一份放排队三态的三格和「同命令按号先后」的连跑；强收 / TERM / 报告那几格在
// tool-test-run-yield-2.test.js（Windows 测试机一份文件 90 秒上限，挤一份里跑不完）。

test('排队先挂号：回放——同命令先到、别命令后到，空出名额同命令的先接上', { timeout: 90_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  // X1（命令 K）和 F（别命令）占满两个名额；X2（命令 K）先到、Y（别命令）后到，都报排队；
  // X1 跑完 ⇒ X2 先于 Y 拿到名额。main 上 X2 要拿到同命令锁才挂号、排在 Y 后面，这一格在
  // main 上红在「X2 先于 Y」——Y 的号已经挂在那里，X1 一放就是 Y 接。
  const scene = makeScene(t, 3, BASE_ENV);
  const x1 = gatedRun(t, scene, 0);
  const holder = gatedRun(t, scene, 2);
  await waitFor(() => startedPids(scene.repos[0]).length === 1 && startedPids(scene.repos[2]).length === 1,
    '两个占名额的没起来');
  const x2 = gatedRun(t, scene, 0);
  await waitFor(() => x2.output.includes('排队（'), '同命令的那份没排上：' + x2.output);
  const y = gatedRun(t, scene, 1);
  await waitFor(() => y.output.includes('排队（'), '别命令的那份没排上：' + y.output);
  assert.equal(startedPids(scene.repos[0]).length, 1, '同命令的那份没等就起了');
  assert.equal(startedPids(scene.repos[1]).length, 0, '别命令的那份没等就起了');

  releaseAll(scene.repos[0]);
  await waitFor(() => startedPids(scene.repos[0]).length === 2,
    'X1 跑完，先到的同命令那份没接上：' + x2.output + ' || ' + y.output);
  assert.equal(startedPids(scene.repos[1]).length, 0, '别命令的那份抢了先到的号的名额');
  releaseAll(scene.repos[0]);
  await waitFor(() => startedPids(scene.repos[1]).length === 1, '同命令的跑完，别命令的没接上');
  releaseAll(scene.repos[1]);
  releaseAll(scene.repos[2]);
  const codes = (await Promise.all([x1, x2, holder, y].map(run => run.closed))).map(([code]) => code);
  assert.deepEqual(codes, [0, 0, 0, 0], x2.output + y.output);
});

test('排队先挂号：让名额——同命令的先到者让着，名额归后到的别命令', { timeout: 90_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  // X1 占一个名额、F 占另一个；X2（同命令）先排上；F 跑完 ⇒ 空出的名额归 Y，
  // X2 占着同命令那份没放之前不起、也不占名额。
  const scene = makeScene(t, 3, BASE_ENV);
  const x1 = gatedRun(t, scene, 0);
  const holder = gatedRun(t, scene, 2);
  await waitFor(() => startedPids(scene.repos[0]).length === 1 && startedPids(scene.repos[2]).length === 1,
    '两个占名额的没起来');
  const x2 = gatedRun(t, scene, 0);
  await waitFor(() => x2.output.includes('排队（'), '同命令的那份没排上：' + x2.output);
  const y = gatedRun(t, scene, 1);
  await waitFor(() => y.output.includes('排队（'), '别命令的那份没排上：' + y.output);

  releaseAll(scene.repos[2]);
  await waitFor(() => startedPids(scene.repos[1]).length === 1,
    '别命令的那份没拿到让出来的名额：' + y.output);
  assert.equal(startedPids(scene.repos[0]).length, 1, '同命令的那份还在让却起了');
  releaseAll(scene.repos[0]);
  await waitFor(() => startedPids(scene.repos[0]).length === 2, 'X1 跑完，同命令那份没接上');
  releaseAll(scene.repos[0]);
  releaseAll(scene.repos[1]);
  const codes = (await Promise.all([x1, x2, holder, y].map(run => run.closed))).map(([code]) => code);
  assert.deepEqual(codes, [0, 0, 0, 0]);
});

test('排队先挂号：同命令三份按号先后；让着的两份不占名额', { timeout: 90_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  // X1 占一个名额、另一个空着：X2、X3（同命令）各挂自己的号、都在让；
  // 后到的 Y（别命令）不等 X1 跑完就拿到空名额——让着的号不占名额。
  // X1 跑完 ⇒ X2 起、X3 还在让；X2 跑完 ⇒ X3 起。
  const scene = makeScene(t, 2, BASE_ENV);
  const x1 = gatedRun(t, scene, 0);
  await waitFor(() => startedPids(scene.repos[0]).length === 1, '占名额的没起来');
  const x2 = gatedRun(t, scene, 0);
  await waitFor(() => x2.output.includes('同项目同命令'), '第二份同命令没报等同命令：' + x2.output);
  const x3 = gatedRun(t, scene, 0);
  await waitFor(() => x3.output.includes('同项目同命令') || x3.output.includes('排队（'),
    '第三份同命令没排上：' + x3.output);
  const mine = () => entriesFor(scene, scene.repos[0]);
  if (process.platform !== 'win32') {
    const names = mine();
    assert.equal(names.length, 2, '同命令两份的挂号不齐：' + entriesOf(scene).join(' '));
    scene.x3Entry = names[names.length - 1];
  }
  const y = gatedRun(t, scene, 1);
  await waitFor(() => startedPids(scene.repos[1]).length === 1,
    '别命令的那份没拿到让出来的名额：' + y.output);
  assert.doesNotMatch(y.output, /排队（/, '别命令的那份还让着了的名额外面排了一次');

  releaseAll(scene.repos[0]);
  await waitFor(() => startedPids(scene.repos[0]).length === 2, 'X1 跑完 X2 没接上');
  assert.equal(startedPids(scene.repos[0]).length, 2, 'X3 抢了 X2 的名额');
  if (process.platform !== 'win32') {
    assert.deepEqual(mine(), [scene.x3Entry], 'X2 撤号以后 X3 没保住自己的号：' + entriesOf(scene).join(' '));
  }
  releaseAll(scene.repos[0]);
  await waitFor(() => startedPids(scene.repos[0]).length === 3, 'X2 跑完 X3 没接上');
  releaseAll(scene.repos[0]);
  releaseAll(scene.repos[1]);
  const codes = (await Promise.all([x1, x2, x3, y].map(run => run.closed))).map(([code]) => code);
  assert.deepEqual(codes, [0, 0, 0, 0]);
});

test('排队先挂号：连跑几轮同命令三份，每轮都按号先后接上', { timeout: 150_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  // 合同要的是 20 轮；Windows 测试机一份文件 90 秒，一轮发三份命令就得十秒上下，
  // Windows 上缩成 5 轮（轮数少些照同一条路走），Mac/CI 照 20。
  const rounds = process.platform === 'win32' ? 5 : 20;
  const scene = makeScene(t, 2, BASE_ENV);
  const other = gatedRun(t, scene, 1);
  await waitFor(() => startedPids(scene.repos[1]).length === 1, '占另一个名额的没起来');
  for (let round = 1; round <= rounds; round += 1) {
    const x1 = gatedRun(t, scene, 0);
    await waitFor(() => startedPids(scene.repos[0]).length >= 3 * (round - 1) + 1,
      `第 ${round} 轮第一份没起`);
    const x2 = gatedRun(t, scene, 0);
    await waitFor(() => x2.output.includes('排队（'), `第 ${round} 轮第二份没排上`);
    const x3 = gatedRun(t, scene, 0);
    await waitFor(() => x3.output.includes('排队（'), `第 ${round} 轮第三份没排上`);
    const before = startedPids(scene.repos[0]).length;
    releaseAll(scene.repos[0]);
    await waitFor(() => startedPids(scene.repos[0]).length === before + 1,
      `第 ${round} 轮第二份没接上（started ${startedPids(scene.repos[0]).length}，该 ${before + 1}）`);
    releaseAll(scene.repos[0]);
    await waitFor(() => startedPids(scene.repos[0]).length === before + 2,
      `第 ${round} 轮第三份没接上（started ${startedPids(scene.repos[0]).length}，该 ${before + 2}）`);
    releaseAll(scene.repos[0]);
    await Promise.all([x1, x2, x3].map(run => run.closed));
  }
  releaseAll(scene.repos[1]);
  await other.closed;
});