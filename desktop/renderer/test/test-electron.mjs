import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { shellQuote } from '../../../test/shell-quote.js';

const require = createRequire(import.meta.url);

// 测试起的 Electron 一扇窗口都不该亮在她屏幕上、不该抢键盘：所有进程都从这个启动层起。
// 启动层按工作树隔离（两棵树借同一份 node_modules 时不能互相换脚本），目录和文件名里没有空格
// （工作树可能在带空格的路径下，NODE_OPTIONS 不剥引号会把预载路径截断），脚本本身整份发布在这里。
export function testElectronLaunchDirectory() {
  const source = fileURLToPath(new URL('.', import.meta.url));
  const base = tmpdir().includes(' ') ? '/tmp' : tmpdir();
  return path.join(base, 'mousecrew-test-electron-' + createHash('sha256').update(source).digest('hex').slice(0, 12));
}

// 每一回测试起的进程都住进自己的 run 目录：同一棵树里几份测试会并发跑，共用一个目录时
// 一份正在重写预载、清 pid，另一份刚好起进程，起来的那个就可能没带上预载（B1 换到同一棵树里）。

function publishLauncher(binary) {
  const base = testElectronLaunchDirectory();
  mkdirSync(base, { recursive: true });
  const directory = mkdtempSync(path.join(base, 'run-'));
  const preload = path.join(directory, 'preload.cjs');
  writeFileSync(preload, readFileSync(new URL('./quiet-test-electron-window-driver.cjs', import.meta.url), 'utf8'));
  const wrapper = path.join(directory, 'run.sh');
  writeFileSync(wrapper, `#!/bin/sh\nNODE_OPTIONS=${shellQuote(`--require ${preload}`)}"\${NODE_OPTIONS:+ $NODE_OPTIONS}" exec ${shellQuote(binary)} "$@"\n`, { mode: 0o755 });
  return wrapper;
}

export function testElectron() {
  const binary = testElectronBinary();
  return process.platform === 'darwin' ? publishLauncher(binary) : binary;
}

// 给「可执行文件不在默认位置」的测试用（比如树路径带空格）：wrapper 还是这一层发的，
// 预载跟着一起发布，⛔ 别在测试里手写 run.sh 指向别处——那个进程会没有预载。
export { publishLauncher as testElectronLauncher };

// macOS 会按应用包把这份测试 Electron 重新拉起（talagentd 把别的 App 的激活记到它头上）：那样起的进程
// 不带参数、不继承环境，照普通 Electron 跑默认页、用她的真家。系统拉起认的是 Info.plist 的 CFBundleExecutable，
// 所以它指向这层入口：没参数（或只带系统可能加的 -psn_）就退，有参数才 exec 真程序。测试照旧直接起
// Contents/MacOS/Electron。真程序的名字不能改：Electron 按可执行文件名是不是 Electron 判自己是不是打包好的 App，
// 改了名 NODE_OPTIONS 就不认（预载丢了，窗口不再透明）、app.isPackaged 也变成真。
export const TEST_ELECTRON_ENTRY_NAME = 'test-electron-entry';
export const TEST_ELECTRON_ENTRY = '#!/bin/sh\nfor arg in "$@"; do case "$arg" in -psn_*) ;; *) exec "${0%/*}/Electron" "$@" ;; esac; done\nexit 0\n';

// 真正要跑的那个可执行文件（缓存修复这类测试要看它），一次都不经 wrapper。
export function testElectronBinary() {
  const original = require('electron');
  if (process.platform !== 'darwin') return original;
  const version = require('electron/package.json').version;
  const cache = fileURLToPath(new URL(`../../node_modules/.cache/mousecrew-test-electron/${version}/`, import.meta.url));
  const app = path.join(cache, 'Electron.app');
  const binary = path.join(app, 'Contents/MacOS/Electron');
  const ready = path.join(cache, 'ready');
  const plistValue = (key, type) => execFileSync('/usr/bin/plutil', ['-extract', key, 'raw', '-expect', type, '-o', '-', path.join(app, 'Contents/Info.plist')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const prepared = () => {
    if (!existsSync(ready)) return false;
    try {
      return plistValue('LSUIElement', 'bool') === 'true' && plistValue('CFBundleExecutable', 'string') === TEST_ELECTRON_ENTRY_NAME
        && readFileSync(path.join(app, 'Contents/MacOS', TEST_ELECTRON_ENTRY_NAME), 'utf8') === TEST_ELECTRON_ENTRY;
    } catch {
      return false;
    }
  };
  if (prepared()) return binary;
  mkdirSync(cache, { recursive: true });
  const lock = path.join(cache, 'prepare.lock');
  const deadline = Date.now() + 60000;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (true) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (prepared()) return binary;
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for test Electron preparation: ${lock}`);
      Atomics.wait(wait, 0, 0, 50);
    }
  }
  try {
    if (prepared()) return binary;
    rmSync(ready, { force: true });
    rmSync(app, { recursive: true, force: true });
    const staging = mkdtempSync(path.join(cache, '.prepare-'));
    try {
      const copy = path.join(staging, 'Electron.app');
      const source = path.dirname(path.dirname(path.dirname(original)));
      const start = performance.now();
      execFileSync('/bin/cp', ['-cR', source, copy]);
      const cloneMs = performance.now() - start;
      const plist = path.join(copy, 'Contents/Info.plist');
      execFileSync('/usr/bin/plutil', ['-replace', 'LSUIElement', '-bool', 'true', plist]);
      writeFileSync(path.join(copy, 'Contents/MacOS', TEST_ELECTRON_ENTRY_NAME), TEST_ELECTRON_ENTRY, { mode: 0o755 });
      execFileSync('/usr/bin/plutil', ['-replace', 'CFBundleExecutable', '-string', TEST_ELECTRON_ENTRY_NAME, plist]);
      const signStart = performance.now();
      // 真程序不再是包的主程序了，它原来的签名还绑着包的 Info.plist：不先单独重签，签整个包会报 invalid Info.plist。
      execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', 'com.github.Electron', path.join(copy, 'Contents/MacOS/Electron')]);
      execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', copy]);
      const signMs = performance.now() - signStart;
      const size = execFileSync('/usr/bin/du', ['-sh', copy], { encoding: 'utf8' }).trim().split(/\s+/)[0];
      renameSync(copy, app);
      writeFileSync(ready, version + '\n');
      if (!prepared()) throw new Error('Test Electron preparation must set LSUIElement=true and make the no-argument entry the bundle executable');
      console.log('TEST_ELECTRON_PREPARE ' + JSON.stringify({ version, cloneMs, signMs, size }));
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  } finally {
    rmSync(lock, { recursive: true });
  }
  return binary;
}

const BASE_PATH = process.platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];

// The whole environment an Electron sample run may see: the fake home, a temporary
// directory, the PATH that starts with the fake claude, and — on Windows — the
// variables the runtime and Chromium resolve their own paths through.
export function testElectronEnv({ home, claudeConfig, bin, tmp, searchPath, extra }) {
  const dirs = searchPath ? [searchPath] : [...(bin ? [bin] : []), ...BASE_PATH];
  const env = {
    HOME: home,
    PATH: dirs.join(path.delimiter),
    TMPDIR: tmp || tmpdir(),
    LANG: 'en_US.UTF-8',
  };
  if (claudeConfig) env.CLAUDE_CONFIG_DIR = claudeConfig;
  if (process.platform === 'darwin') env.CFFIXED_USER_HOME = home;
  if (process.platform === 'win32') {
    env.USERPROFILE = home;
    env.TEMP = env.TMPDIR;
    env.TMP = env.TMPDIR;
    env.APPDATA = path.join(home, 'AppData', 'Roaming');
    env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
    for (const key of ['SystemRoot', 'SystemDrive', 'WINDIR', 'COMSPEC', 'PATHEXT', 'NUMBER_OF_PROCESSORS']) {
      if (process.env[key]) env[key] = process.env[key];
    }
  }
  return extra ? { ...env, ...extra } : env;
}
