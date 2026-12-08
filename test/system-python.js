// 测试里「拿哪个 Python 直接跑工具、它能不能用」只在这里判。
// POSIX：就是原来的 /usr/bin/python3，能不能用照原来 fs.existsSync 那样判。
// win32：PATH 上的 python（在 tool-affected-tests 里定的做法），起不来或低于 3.9 给一个带理由的跳过字符串。
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { toShellPath } = require('./agent-shell');

const WINDOWS = process.platform === 'win32';
const executable = WINDOWS ? 'python' : '/usr/bin/python3';
// 起 Python 时给什么 PATH：POSIX 照原来的紧 PATH；Windows 上工具要找到宿主 PATH 上的东西。
const spawnPath = WINDOWS ? process.env.PATH || '' : '/usr/bin:/bin';

function detectSkip() {
  if (!WINDOWS) return fs.existsSync(executable) ? false : 'system Python unavailable';
  const probe = spawnSync(executable, ['-c', 'import sys; print("%d.%d" % sys.version_info[:2])'], {
    encoding: 'utf8', timeout: 60_000, env: { PATH: spawnPath, LANG: 'en_US.UTF-8', PYTHON_MANAGER_AUTOMATIC_INSTALL: '0' },
  });
  if (probe.status !== 0) {
    return `Windows 上没有能用的 python（PATH 上的 python 起不来：${(probe.stderr || probe.error?.message || '').trim().split('\n')[0]}）`;
  }
  const [major, minor] = String(probe.stdout).trim().split('.').map(Number);
  if (major < 3 || (major === 3 && minor < 9)) return `Windows 上的 python ${probe.stdout.trim()} 低于 3.9`;
  return false;
}

// 起 Python 时照启动器那样带 -X utf8：Windows 上 Python 默认按本地代码页输出，工具打中文和 ⛔
// 会 UnicodeEncodeError、整条 stdout 是空的；启动器的 -E 又挡住 PYTHONUTF8，所以只认这个开关。
const flags = ['-X', 'utf8'];

// 给「拿紧 PATH 起假 Python、假 Python 再转给真 Python」那几处用：那几处 PATH 上只剩假程序，
// 光写 python 会转回自己（Windows 上递归、Mac 上找不到），要一个绝对路径。
function resolvedPython() {
  if (!WINDOWS) return executable;
  for (const directory of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(directory, 'python.exe');
    if (fs.existsSync(candidate)) return toShellPath(candidate);
  }
  return executable;
}

const skip = detectSkip();
let toolPython = executable;
let toolSkip = skip;
if (WINDOWS && skip) {
  const probe = spawnSync('py', ['-3', '-c', 'import json,sys; print(json.dumps([sys.executable,*sys.version_info[:2]]))'], {
    encoding: 'utf8', timeout: 60_000, env: { PATH: spawnPath, SystemRoot: process.env.SystemRoot, PYTHON_MANAGER_AUTOMATIC_INSTALL: '0' },
  });
  if (probe.status === 0) {
    try {
      const [candidate, major, minor] = JSON.parse(probe.stdout);
      if (path.isAbsolute(candidate) && (major > 3 || (major === 3 && minor >= 9))) {
        toolPython = candidate;
        toolSkip = false;
      }
    } catch {}
  }
}

module.exports = { python: executable, absolute: resolvedPython(), spawnPath, flags, skip, toolPython, toolSkip };