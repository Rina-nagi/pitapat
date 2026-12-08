const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '../..');
const phases = ['install-root', 'install-desktop', 'root-tests', 'renderer-tests', 'build', 'backend', 'terminal', 'pi'];
const lanes = {
  backend: phases.filter(phase => phase !== 'renderer-tests'),
  full: [...phases.filter(phase => phase !== 'renderer-tests'), 'renderer-tests'],
};
const testDirectories = { 'root-tests': 'test', 'renderer-tests': 'desktop/renderer/test' };
const testEndings = { 'root-tests': '.test.js', 'renderer-tests': '.test.mjs' };
const listedE2eDirectory = 'test/e2e';
const testBudgets = { 'root-tests': { floor: 1500, perFile: 5 }, 'renderer-tests': { floor: 3000, perFile: 13 } };
// GitHub 的 Windows 机器实测每份 6～10.6 秒：每片 100 份最慢约 1060 秒，给根测试 1500 秒保底留三成余量
const githubShardFiles = 100;

function laneName() {
  const name = process.env.WINDOWS_CHECK_LANE || 'backend';
  if (!lanes[name]) throw new Error(`Unknown WINDOWS_CHECK_LANE: ${name}`);
  return name;
}

function lanePhases(name = laneName()) {
  return lanes[name];
}

function listedOwner(name) {
  if (name.startsWith(`${listedE2eDirectory}/`)) return 'renderer-tests';
  return Object.keys(testDirectories).find(phase => name.startsWith(`${testDirectories[phase]}/`));
}

function listedFiles(phase) {
  const listed = process.env.WINDOWS_CHECK_TEST_FILES;
  if (!listed) return null;
  const relative = listed.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    .map(line => path.relative(root, path.resolve(root, line)).split(path.sep).join('/'));
  const owned = relative.filter(name => listedOwner(name) === phase);
  const missing = owned.filter(name => !fs.existsSync(path.join(root, name)));
  if (missing.length) throw new Error(`WINDOWS_CHECK_TEST_FILES names files that do not exist: ${missing.join(', ')}`);
  const foreign = relative.filter(name => !listedOwner(name));
  if (foreign.length) throw new Error(`WINDOWS_CHECK_TEST_FILES names files outside ${Object.values(testDirectories).join(' or ')}: ${foreign.join(', ')}`);
  const lane = laneName();
  const unplanned = relative.filter(name => !lanePhases(lane).includes(listedOwner(name)));
  if (unplanned.length) throw new Error(`WINDOWS_CHECK_TEST_FILES names files the ${lane} lane does not run (they need the full lane): ${unplanned.join(', ')}`);
  return owned.sort();
}

function testShard(phase) {
  if (phase !== 'root-tests') return null;
  const value = process.env.WINDOWS_CHECK_TEST_SHARD;
  if (value === undefined) return null;
  const match = /^(\d+)\/(\d+)$/.exec(value);
  const index = match ? Number(match[1]) : NaN;
  const total = match ? Number(match[2]) : NaN;
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || index < 1 || total < 1 || index > total) {
    throw new Error(`WINDOWS_CHECK_TEST_SHARD must be <k>/<N> with 1 <= k <= N; this one is ${JSON.stringify(value)}`);
  }
  return { index, total };
}

function testFiles(phase) {
  const directory = testDirectories[phase];
  const listed = listedFiles(phase);
  const files = listed ? listed.map(name => path.join(root, name))
    : fs.readdirSync(path.join(root, directory)).filter(name => name.endsWith(testEndings[phase]))
      .sort().map(name => path.join(root, directory, name));
  const shard = testShard(phase);
  const picked = shard ? files.filter((file, index) => index % shard.total === shard.index - 1) : files;
  return { files: picked, whole: !listed && picked.length === files.length };
}

function githubShards() {
  return Math.max(1, Math.ceil(testFiles('root-tests').files.length / githubShardFiles));
}

function plan(phase, directory) {
  const desktop = path.join(root, 'desktop');
  const npm = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  if (phase === 'install-root') {
    return { command: process.execPath, args: [npm, 'ci'], cwd: root, seconds: 300 };
  }
  if (phase === 'install-desktop') {
    return { command: process.execPath, args: [path.join(__dirname, 'install-desktop.cjs')], cwd: root, seconds: 900 };
  }
  if (phase === 'root-tests' || phase === 'renderer-tests') {
    const { files, whole } = testFiles(phase);
    const cwd = phase === 'root-tests' ? root : desktop;
    // Windows 一条命令行最多 32,767 字：整个目录交给 node --test 自己展开通配（Node 21 起），只有点名、分片才逐个列相对路径
    const named = (whole ? [path.join(root, testDirectories[phase], `*${testEndings[phase]}`)] : files)
      .map(file => path.relative(cwd, file).split(path.sep).join('/'));
    const args = phase === 'root-tests' ? ['--require', './test/clean-caller-env.js', '--test', '--test-timeout=90000'] : ['--test'];
    const name = phase === 'root-tests' ? 'WINDOWS_CHECK_ROOT_CONCURRENCY' : 'WINDOWS_CHECK_RENDERER_CONCURRENCY';
    const concurrency = process.env[name];
    if (concurrency !== undefined) {
      if (!/^[1-9]\d*$/.test(concurrency) || !Number.isSafeInteger(Number(concurrency))) throw new Error(`${name} must be a positive integer`);
      args.push(`--test-concurrency=${concurrency}`);
    }
    args.push('--test-reporter=spec', '--test-reporter-destination=stdout',
      `--test-reporter=${pathToFileURL(path.join(__dirname, 'test-reporter.cjs')).href}`,
      `--test-reporter-destination=${path.join(directory, 'events.jsonl')}`, ...named);
    const budget = testBudgets[phase];
    return { command: process.execPath, args, cwd, seconds: Math.max(budget.floor, files.length * budget.perFile), files,
      ...(phase === 'renderer-tests' ? { prepare: { command: process.execPath, args: [npm, 'run', 'pretest:renderer'], cwd: desktop, seconds: 120 } } : {}) };
  }
  if (phase === 'build') return { command: process.execPath, args: [npm, 'run', 'build'], cwd: desktop, seconds: 300 };
  if (phase === 'backend') return { command: process.execPath, args: [path.join(__dirname, 'backend.cjs')], cwd: root, seconds: 90 };
  if (phase === 'terminal') return { command: path.join(desktop, 'node_modules/electron/dist/electron.exe'), args: [path.join(__dirname, 'electron.cjs')], cwd: root, seconds: 90 };
  if (phase === 'pi') return { command: path.join(desktop, 'node_modules/electron/dist/electron.exe'), args: [path.join(desktop, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'), '--version'], cwd: root, seconds: 60 };
  throw new Error(`Unknown phase: ${phase}`);
}

module.exports = { root, phases, laneName, lanePhases, testShard, githubShards, plan };
