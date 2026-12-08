// 装桌面依赖这一段：npm ci 之后把 Electron 程序装好，并当场证明这份程序能起。
// 下载走 npm run pretest:renderer 那条现成的路（node_modules/electron/install.js），不另写一套。
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const desktop = path.join(root, 'desktop');
const npm = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
const GITHUB = 'https://github.com/electron/electron/releases/download/';
const INSTALL_SECONDS = 600;
const PROGRESS_SECONDS = 30;

function step(label, command, args, options) {
  const started = Date.now();
  console.log(`${label}：开始（${new Date().toISOString()}）`);
  const result = spawnSync(command, args, { windowsHide: true, ...options });
  if (result.error) throw new Error(`${label} 起不来：${result.error.message}`);
  if (result.status !== 0) throw new Error(`${label} 退出码 ${result.status}${result.signal ? `（${result.signal}）` : ''}`);
  console.log(`${label}：用了 ${seconds(started)} 秒`);
}

function seconds(since) {
  return Math.round((Date.now() - since) / 1000);
}

// @electron/get 按「下载地址去掉文件名」的 sha256 分格存缓存（Cache.getCacheDirectory），换了下载源就认不到已经下好的那份。
function cacheCell(source, version) {
  const url = new URL(`${source}v${version}/file`);
  url.pathname = path.posix.dirname(url.pathname);
  return crypto.createHash('sha256').update(url.toString()).digest('hex');
}

function entries(directory) {
  try {
    return fs.readdirSync(directory);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
}

function zipsOf(directory, version) {
  return entries(directory).filter((name) => name.startsWith(`electron-v${version}-`) && name.endsWith('.zip'))
    .map((name) => path.join(directory, name));
}

function cacheState(env, version) {
  const source = env.ELECTRON_MIRROR || GITHUB;
  const cell = cacheCell(source, version);
  const cacheRoot = env.electron_config_cache;
  if (!cacheRoot) return `没设 electron_config_cache、没有共用缓存，要从 ${source} 现下`;
  const named = new Map([[cacheCell(GITHUB, version), 'GitHub'], [cell, source]]);
  const elsewhere = entries(cacheRoot).filter((other) => other !== cell && zipsOf(path.join(cacheRoot, other), version).length)
    .map((other) => `${named.get(other) || '认不出下载源'}（${other}）`);
  const here = zipsOf(path.join(cacheRoot, cell), version).length ? '有' : '没有';
  return `缓存 ${cacheRoot} 里 ${cell}（${source}）这一格${here}这个版本${elsewhere.length ? `；${elsewhere.join('、')}那格有` : ''}`;
}

function downloaded(tempRoot, version) {
  const bytes = entries(tempRoot).filter((name) => name.startsWith('electron-download-'))
    .flatMap((name) => zipsOf(path.join(tempRoot, name), version))
    .reduce((sum, file) => sum + (fs.statSync(file, { throwIfNoEntry: false })?.size || 0), 0);
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

function installElectron({ cwd, version, env = process.env, tempRoot = os.tmpdir(), log = console.log }) {
  const cache = cacheState(env, version);
  const started = Date.now();
  log(`Electron v${version}：${cache}`);
  const child = spawn(process.execPath, ['node_modules/electron/install.js'], { cwd, env, stdio: 'inherit', windowsHide: true });
  return new Promise((resolve, reject) => {
    let late = null;
    const ticker = setInterval(() => log(`装 Electron 程序：已等 ${seconds(started)} 秒，已下 ${downloaded(tempRoot, version)}`), PROGRESS_SECONDS * 1000);
    const deadline = setTimeout(() => {
      late = `Electron v${version} 装了 ${INSTALL_SECONDS} 秒没装完、已停：${cache}；${INSTALL_SECONDS} 秒只下了 ${downloaded(tempRoot, version)}。先在这台预热这个版本的缓存再跑，这一轮不拿去归因代码`;
      child.kill();
    }, INSTALL_SECONDS * 1000);
    const settle = (error) => { clearInterval(ticker); clearTimeout(deadline); error ? reject(error) : resolve(); };
    child.on('error', (error) => settle(new Error(`Electron 程序下载（node_modules/electron/install.js）起不来：${error.message}`)));
    child.on('exit', (code, signal) => {
      if (late) return settle(new Error(late));
      if (code !== 0) return settle(new Error(`Electron 程序下载（node_modules/electron/install.js）退出码 ${code}${signal ? `（${signal}）` : ''}`));
      log(`装 Electron 程序：用了 ${seconds(started)} 秒`);
      settle();
    });
  });
}

function expectedElectronVersion(manifest) {
  const pinned = manifest?.devDependencies?.electron;
  if (typeof pinned !== 'string' || !/^\d+\.\d+\.\d+$/.test(pinned)) {
    throw new Error(`desktop/package.json 里 electron 不是钉死的版本号：${pinned}`);
  }
  return pinned;
}

function reportedElectronVersion(output) {
  const match = /^electron-version:(\d+\.\d+\.\d+)$/m.exec(output || '');
  return match ? match[1] : null;
}

async function installDesktop() {
  step('npm ci（desktop）', process.execPath, [npm, 'ci'], { cwd: desktop, stdio: 'inherit' });
  const expected = expectedElectronVersion(JSON.parse(fs.readFileSync(path.join(desktop, 'package.json'), 'utf8')));
  await installElectron({ cwd: desktop, version: expected });

  const executable = path.join(desktop, 'node_modules/electron/dist/electron.exe');
  const proof = spawnSync(executable, ['-e', 'console.log("electron-version:" + process.versions.electron)'], {
    cwd: desktop, encoding: 'utf8', timeout: 120_000, windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  if (proof.error) throw new Error(`Electron 程序起不来：${proof.error.message}`);
  if (proof.status !== 0) throw new Error(`Electron 程序起不来，退出码 ${proof.status}${proof.stderr ? `：${proof.stderr.trim()}` : ''}`);
  const reported = reportedElectronVersion(proof.stdout);
  if (!reported) throw new Error(`Electron 程序没报出版本：${JSON.stringify(proof.stdout)}`);
  if (reported !== expected) throw new Error(`Electron 版本不对：起起来的是 ${reported}，desktop/package.json 要 ${expected}`);
  console.log(`Electron 程序：dist/electron.exe 起得来，process.versions.electron=${reported}，desktop/package.json 要 ${expected}`);
}

if (require.main === module) {
  installDesktop().catch((error) => {
    console.error(`装桌面依赖这一段失败：${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { expectedElectronVersion, reportedElectronVersion, cacheCell, installElectron };
