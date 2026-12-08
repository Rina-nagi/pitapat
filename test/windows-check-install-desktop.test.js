const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { plan, root } = require('../scripts/windows-check/plan.cjs');
const { expectedElectronVersion, reportedElectronVersion, cacheCell, installElectron } = require('../scripts/windows-check/install-desktop.cjs');
const { temporaryRoot } = require('./server-cli-fixture.cjs');

const GITHUB = 'https://github.com/electron/electron/releases/download/';
const MIRROR = 'https://npmmirror.com/mirrors/electron/';

test('the install-desktop phase installs and proves Electron after npm ci', () => {
  const installed = plan('install-desktop', path.join(root, 'unused'));
  assert.equal(installed.command, process.execPath);
  assert.deepEqual(installed.args, [path.join(root, 'scripts/windows-check/install-desktop.cjs')]);
  assert.equal(installed.cwd, root);
  assert.ok(installed.seconds >= 600);
});

test('installing root dependencies and preparing the renderer tests stay as they were', () => {
  const installed = plan('install-root', path.join(root, 'unused'));
  assert.equal(installed.cwd, root);
  assert.match(installed.args.join(' '), /npm-cli\.js ci$/);
  const renderer = plan('renderer-tests', path.join(root, 'unused'));
  assert.equal(renderer.prepare.args.at(-1), 'pretest:renderer');
});

test('the Electron version proof compares against the pinned desktop/package.json version', () => {
  assert.equal(expectedElectronVersion({ devDependencies: { electron: '44.4.5' } }), '44.4.5');
  assert.throws(() => expectedElectronVersion({ devDependencies: { electron: '^44.4.5' } }), /钉死的版本号/);
  assert.equal(reportedElectronVersion('electron-version:44.4.5\n'), '44.4.5');
  assert.equal(reportedElectronVersion('something else\n'), null);
});

test('the cache cell is the directory @electron/get files that download under', () => {
  assert.equal(cacheCell(GITHUB, '44.11.6'), 'f1ce77fe6ffd714aa49451acc852481ae42759abdae278e2f193a841b6251e6a');
  assert.equal(cacheCell(GITHUB, '44.4.5'), 'bfa62fe1b54e5e709b522b5f731c7644136b8ab3a8123f8d2facc4ecf2b925fe');
  assert.equal(cacheCell(MIRROR, '44.4.5'), 'c8c564d05b9869a5b44438a22a97b2dff68f1a1f08afa0ff908977fcefc64ea9');
});

function fakeDesktop(t, installScript) {
  const { root: base } = temporaryRoot(t);
  const desktop = path.join(base, 'desktop');
  fs.mkdirSync(path.join(desktop, 'node_modules/electron'), { recursive: true });
  fs.writeFileSync(path.join(desktop, 'node_modules/electron/install.js'), installScript);
  return { base, desktop };
}

test('a stuck Electron download says how far it got every 30 seconds and is stopped at 600 seconds naming the empty cache cell', async (t) => {
  const { base, desktop } = fakeDesktop(t, 'setInterval(() => {}, 1 << 30);\n');
  const cache = path.join(base, 'cache');
  const temp = path.join(base, 'tmp');
  fs.mkdirSync(path.join(cache, cacheCell(GITHUB, '9.9.9')), { recursive: true });
  fs.writeFileSync(path.join(cache, cacheCell(GITHUB, '9.9.9'), 'electron-v9.9.9-win32-x64.zip'), '');
  const lines = [];
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  const env = { ...process.env, ELECTRON_MIRROR: MIRROR, electron_config_cache: cache };
  const running = installElectron({ cwd: desktop, version: '9.9.9', env, tempRoot: temp, log: (line) => lines.push(line) });
  const stopped = assert.rejects(running, (error) => {
    assert.match(error.message, /Electron v9\.9\.9 装了 600 秒没装完、已停/);
    assert.ok(error.message.includes(`${cacheCell(MIRROR, '9.9.9')}（${MIRROR}）这一格没有这个版本`), error.message);
    assert.ok(error.message.includes(`GitHub（${cacheCell(GITHUB, '9.9.9')}）那格有`), error.message);
    assert.match(error.message, /600 秒只下了 3\.0 MB。先在这台预热这个版本的缓存再跑/);
    return true;
  });
  assert.match(lines[0], /这一格没有这个版本；GitHub/);
  t.mock.timers.tick(30_000);
  assert.equal(lines.at(-1), '装 Electron 程序：已等 30 秒，已下 0.0 MB');
  fs.mkdirSync(path.join(temp, 'electron-download-abc'), { recursive: true });
  fs.writeFileSync(path.join(temp, 'electron-download-abc', 'electron-v9.9.9-win32-x64.zip'), Buffer.alloc(3 * 1048576));
  t.mock.timers.tick(30_000);
  assert.equal(lines.at(-1), '装 Electron 程序：已等 60 秒，已下 3.0 MB');
  t.mock.timers.tick(539_999);
  assert.equal(lines.length, 20);
  t.mock.timers.tick(1);
  await stopped;
  t.mock.timers.reset();
});

test('an Electron download that finishes or fails on its own is not reported as stuck', async (t) => {
  const done = fakeDesktop(t, 'process.exit(0);\n');
  const lines = [];
  const env = { ...process.env };
  delete env.electron_config_cache;
  delete env.ELECTRON_MIRROR;
  await installElectron({ cwd: done.desktop, version: '9.9.9', env, tempRoot: path.join(done.base, 'tmp'), log: (line) => lines.push(line) });
  assert.equal(lines[0], `Electron v9.9.9：没设 electron_config_cache、没有共用缓存，要从 ${GITHUB} 现下`);
  assert.match(lines.at(-1), /^装 Electron 程序：用了 \d+ 秒$/);
  const failed = fakeDesktop(t, 'process.exit(3);\n');
  await assert.rejects(installElectron({ cwd: failed.desktop, version: '9.9.9', env, tempRoot: path.join(failed.base, 'tmp'), log: () => {} }),
    /install\.js）退出码 3$/);
});
