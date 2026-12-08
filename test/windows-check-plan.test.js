const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const desktop = path.join(root, 'desktop');
const scripts = path.join(root, 'scripts/windows-check');
const temporary = path.join(os.tmpdir(), 'windows-check-plan-test');
const output = path.join(temporary, 'windows-check-results');
const npm = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');

function originalPlan(lane) {
  const install = (phase, cwd, seconds) => ({ phase, command: process.execPath, args: [npm, 'ci'], cwd, seconds });
  const tests = phase => {
    const isRoot = phase === 'root-tests';
    const directory = isRoot ? 'test' : 'desktop/renderer/test';
    const ending = isRoot ? '.test.js' : '.test.mjs';
    const files = fs.readdirSync(path.join(root, directory)).filter(name => name.endsWith(ending))
      .sort().map(name => path.join(root, directory, name));
    const cwd = isRoot ? root : desktop;
    const named = [isRoot ? 'test/*.test.js' : 'renderer/test/*.test.mjs'];
    const args = isRoot ? ['--require', './test/clean-caller-env.js', '--test', '--test-timeout=90000'] : ['--test'];
    args.push('--test-reporter=spec', '--test-reporter-destination=stdout',
      `--test-reporter=${pathToFileURL(path.join(scripts, 'test-reporter.cjs')).href}`,
      `--test-reporter-destination=${path.join(output, phase, 'events.jsonl')}`, ...named);
    return { phase, command: process.execPath, args, cwd, seconds: isRoot ? Math.max(1500, files.length * 5) : Math.max(3000, files.length * 13), files,
      ...(!isRoot ? { prepare: { command: process.execPath, args: [npm, 'run', 'pretest:renderer'], cwd: desktop, seconds: 120 } } : {}) };
  };
  const electron = path.join(desktop, 'node_modules/electron/dist/electron.exe');
  const phases = [
    install('install-root', root, 300),
    { phase: 'install-desktop', command: process.execPath, args: [path.join(scripts, 'install-desktop.cjs')], cwd: root, seconds: 900 },
    tests('root-tests'),
    { phase: 'build', command: process.execPath, args: [npm, 'run', 'build'], cwd: desktop, seconds: 300 },
    { phase: 'backend', command: process.execPath, args: [path.join(scripts, 'backend.cjs')], cwd: root, seconds: 90 },
    { phase: 'terminal', command: electron, args: [path.join(scripts, 'electron.cjs')], cwd: root, seconds: 90 },
    { phase: 'pi', command: electron, args: [path.join(desktop, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'), '--version'], cwd: root, seconds: 60 },
  ];
  if (lane === 'full') phases.push(tests('renderer-tests'));
  return { lane, phases };
}

function readPlan(lane, overrides) {
  const env = { ...process.env, RUNNER_TEMP: temporary, WINDOWS_CHECK_LANE: lane };
  for (const name of ['WINDOWS_CHECK_TEST_FILES', 'WINDOWS_CHECK_TEST_SHARD', 'WINDOWS_CHECK_ROOT_CONCURRENCY', 'WINDOWS_CHECK_RENDERER_CONCURRENCY']) delete env[name];
  Object.assign(env, overrides);
  return JSON.parse(execFileSync(process.execPath, [path.join(scripts, 'run.cjs'), '--plan'], { env, encoding: 'utf8', timeout: 10000 }));
}

const rootTests = plan => plan.phases.find(phase => phase.phase === 'root-tests');

for (const lane of ['backend', 'full']) {
  test(`Windows ${lane} plan keeps the original lane output when concurrency is unset`, () => {
    assert.deepEqual(readPlan(lane, {}), originalPlan(lane));
  });

  test(`Windows ${lane} plan only adds the requested test concurrency arguments`, () => {
    const expected = originalPlan(lane);
    for (const phase of expected.phases) {
      if (phase.phase === 'root-tests') phase.args.splice(4, 0, '--test-concurrency=6');
      if (phase.phase === 'renderer-tests') phase.args.splice(1, 0, '--test-concurrency=3');
    }
    assert.deepEqual(readPlan(lane, { WINDOWS_CHECK_ROOT_CONCURRENCY: '6', WINDOWS_CHECK_RENDERER_CONCURRENCY: '3' }), expected);
  });

  test(`Windows ${lane} plan hands a whole test directory to node --test as one glob, so the command line does not grow with the file count`, () => {
    const planned = readPlan(lane, {});
    const tested = planned.phases.filter(phase => phase.phase === 'root-tests' || phase.phase === 'renderer-tests');
    assert.equal(tested.length, lane === 'full' ? 2 : 1);
    for (const phase of tested) {
      const named = phase.args.filter(arg => arg.endsWith('.test.js') || arg.endsWith('.test.mjs'));
      assert.deepEqual(named, [phase.phase === 'root-tests' ? 'test/*.test.js' : 'renderer/test/*.test.mjs']);
      const expanded = fs.globSync(named[0], { cwd: phase.cwd }).map(name => path.join(phase.cwd, name)).sort();
      assert.deepEqual(expanded, [...phase.files].sort(), `${phase.phase}: what node --test expands must be exactly what summarize-tests waits for`);
      assert.ok(phase.files.every(file => path.isAbsolute(file)), `${phase.phase} files must stay absolute for summarize-tests`);
    }
  });
}

test('根测试按 WINDOWS_CHECK_TEST_SHARD 切成 N 份：拼起来不重不漏，每份的文件名也进了命令行', () => {
  const all = rootTests(readPlan('backend', {})).files;
  const parts = [1, 2, 3, 4, 5].map(index => rootTests(readPlan('backend', { WINDOWS_CHECK_TEST_SHARD: `${index}/5` })));
  assert.equal(new Set(parts.flatMap(part => part.files)).size, all.length);
  assert.deepEqual(parts.flatMap(part => part.files).sort(), [...all].sort());
  parts.forEach((part, index) => {
    assert.deepEqual(part.files, all.filter((file, position) => position % 5 === index));
    const named = part.args.filter(arg => arg.endsWith('.test.js'));
    assert.deepEqual(named, part.files.map(file => path.relative(part.cwd, file).split(path.sep).join('/')));
  });
});

test('WINDOWS_CHECK_TEST_SHARD 和 WINDOWS_CHECK_TEST_FILES 一起设时在名单里再分', () => {
  const listed = rootTests(readPlan('backend', {})).files.slice(0, 7);
  const named = listed.map(file => path.relative(root, file).split(path.sep).join('/')).join('\n');
  const part = rootTests(readPlan('backend', { WINDOWS_CHECK_TEST_SHARD: '2/3', WINDOWS_CHECK_TEST_FILES: named }));
  assert.deepEqual(part.files, [listed[1], listed[4]]);
});

test('WINDOWS_CHECK_TEST_SHARD 不是 k/N 时当场报错、点名这个变量', () => {
  for (const value of ['', '1', '1/', '/5', '0/5', '6/5', '1/0', 'a/b', '1/2/3', '-1/2', ' 1/5', '2/1']) {
    assert.throws(() => readPlan('backend', { WINDOWS_CHECK_TEST_SHARD: value }), /WINDOWS_CHECK_TEST_SHARD/, value);
  }
});

test('1/1 是合法的两个正整数：整份照跑，不因为只有一份就被拒', () => {
  const whole = rootTests(readPlan('backend', {}));
  assert.deepEqual(rootTests(readPlan('backend', { WINDOWS_CHECK_TEST_SHARD: '1/1' })), whole);
});

test('界面测试不分片：设了分片也只分根测试', () => {
  const renderer = plan => plan.phases.find(phase => phase.phase === 'renderer-tests');
  assert.deepEqual(renderer(readPlan('full', { WINDOWS_CHECK_TEST_SHARD: '2/5' })), renderer(originalPlan('full')));
});

const rendererTests = plan => plan.phases.find(phase => phase.phase === 'renderer-tests');
const relative = (cwd, files) => files.map(file => path.relative(cwd, file).split(path.sep).join('/'));

test('整份根测试的总秒数按份数算：每份 5 秒，份数一多就超过 1500 保底', () => {
  const whole = rootTests(readPlan('backend', {}));
  assert.ok(whole.files.length * 5 > 1500, `这份仓里只有 ${whole.files.length} 份根测试，用不到按份数算那一支`);
  assert.equal(whole.seconds, whole.files.length * 5);
});

test('界面测试的总秒数按份数算：每份 13 秒、至少 3000', () => {
  const renderer = rendererTests(readPlan('full', {}));
  assert.equal(renderer.seconds, Math.max(3000, renderer.files.length * 13));
});

test('只点几份时两段都落在保底：根 1500、界面 3000', () => {
  const root2 = rootTests(readPlan('backend', {})).files.slice(0, 2);
  const renderer2 = rendererTests(readPlan('full', {})).files.slice(0, 2);
  const listed = [...relative(root, root2), ...relative(root, renderer2)].join('\n');
  const planned = readPlan('full', { WINDOWS_CHECK_TEST_FILES: listed });
  assert.deepEqual([rootTests(planned).files.length, rendererTests(planned).files.length], [2, 2]);
  assert.equal(rootTests(planned).seconds, 1500);
  assert.equal(rendererTests(planned).seconds, 3000);
});

test('分 5 片时每片按自己那片的份数算，不按整份', () => {
  const whole = rootTests(readPlan('backend', {}));
  for (const index of [1, 2, 3, 4, 5]) {
    const part = rootTests(readPlan('backend', { WINDOWS_CHECK_TEST_SHARD: `${index}/5` }));
    assert.equal(part.seconds, Math.max(1500, part.files.length * 5));
    assert.ok(part.seconds < whole.seconds, `第 ${index} 片 ${part.seconds} 秒，没比整份 ${whole.seconds} 秒少`);
  }
});

function readShards(overrides) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-check-shards-'));
  try {
    const outputFile = path.join(directory, 'github-output');
    const env = { ...process.env, GITHUB_OUTPUT: outputFile };
    for (const name of ['WINDOWS_CHECK_TEST_FILES', 'WINDOWS_CHECK_TEST_SHARD', 'WINDOWS_CHECK_LANE']) delete env[name];
    Object.assign(env, overrides);
    const printed = execFileSync(process.execPath, [path.join(scripts, 'run.cjs'), 'shards'], { env, encoding: 'utf8', timeout: 10000 });
    const written = fs.readFileSync(outputFile, 'utf8');
    return { printed, written, values: Object.fromEntries(written.trim().split('\n').map(line => line.split('='))) };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test('GitHub 上根测试分几片按份数算：每片不超过 100 份、拼起来不重不漏，每片的总秒数都落在 1500 保底里', () => {
  const all = rootTests(readPlan('backend', {})).files;
  const { printed, written, values } = readShards({});
  const count = Number(values.count);
  assert.equal(count, Math.ceil(all.length / 100), `${all.length} 份该分 ${Math.ceil(all.length / 100)} 片`);
  assert.deepEqual(JSON.parse(values.list), Array.from({ length: count }, (_, index) => index + 1), '矩阵的片号和片数是同一个数');
  assert.equal(printed, written, '写进 GITHUB_OUTPUT 的和打出来的是同一份');
  const parts = JSON.parse(values.list).map(index => rootTests(readPlan('backend', { WINDOWS_CHECK_TEST_SHARD: `${index}/${count}` })));
  assert.deepEqual(parts.flatMap(part => part.files).sort(), [...all].sort());
  for (const [index, part] of parts.entries()) {
    assert.ok(part.files.length <= 100, `第 ${index + 1} 片 ${part.files.length} 份，超过 100`);
    assert.equal(part.seconds, 1500);
  }
});

test('GitHub 上只点几份根测试时只开一片', () => {
  const listed = rootTests(readPlan('backend', {})).files.slice(0, 3).map(file => path.relative(root, file).split(path.sep).join('/'));
  const { values } = readShards({ WINDOWS_CHECK_TEST_FILES: listed.join('\n') });
  assert.equal(values.count, '1');
  assert.equal(values.list, '[1]');
});

test('点了 test/e2e/ 下的端到端：归界面测试那段、排在构建之后，名字按 desktop/ 相对，根测试那段不收', () => {
  const planned = readPlan('full', { WINDOWS_CHECK_TEST_FILES: 'test/e2e/onboarding.e2e.js' });
  assert.deepEqual(rendererTests(planned).files, [path.join(root, 'test/e2e/onboarding.e2e.js')]);
  assert.equal(rendererTests(planned).args.at(-1), '../test/e2e/onboarding.e2e.js');
  assert.deepEqual(rootTests(planned).files, []);
  const order = planned.phases.map(phase => phase.phase);
  assert.ok(order.indexOf('build') < order.indexOf('renderer-tests'), order.join(' → '));
});

test('只跑后台的车道点了端到端或界面测试：当场报错点名要 full，不悄悄一份都不跑', () => {
  const [renderer] = relative(root, rendererTests(readPlan('full', {})).files);
  for (const name of ['test/e2e/onboarding.e2e.js', renderer]) {
    assert.throws(() => readPlan('backend', { WINDOWS_CHECK_TEST_FILES: `test/windows-check-plan.test.js\n${name}` }),
      error => String(error.stderr).includes(`the backend lane does not run (they need the full lane): ${name}`), name);
  }
});
