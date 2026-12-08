const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAC_EXECUTABLE = '/Applications/KimiCU.app/Contents/MacOS/kimi-cu';
const WINDOWS_EXECUTABLE_NAME = 'kimi-cu.exe';
const WINDOWS_DIRECTORY_NAMES = ['Kimi Computer Use', 'KimiCU'];

function windowsCandidates(env) {
  const candidates = [];
  if (env.KIMI_CU_WINDOWS_EXE) candidates.push(env.KIMI_CU_WINDOWS_EXE);
  if (env.KIMI_CU_WINDOWS_HOME) {
    candidates.push(path.win32.join(env.KIMI_CU_WINDOWS_HOME, WINDOWS_EXECUTABLE_NAME));
  }
  if (env.LOCALAPPDATA) {
    for (const name of WINDOWS_DIRECTORY_NAMES) {
      candidates.push(path.win32.join(env.LOCALAPPDATA, name, WINDOWS_EXECUTABLE_NAME));
    }
  }
  return candidates;
}

function reachable(file, mode) {
  try {
    fs.accessSync(file, mode);
    return true;
  } catch {
    return false;
  }
}

function canonical(file, platform) {
  return platform === 'win32' ? path.win32.normalize(file).toLowerCase() : path.resolve(file);
}

function resolvedDirectory(directory, platform) {
  try {
    return fs.realpathSync(directory);
  } catch {
    return (platform === 'win32' ? path.win32 : path).resolve(directory);
  }
}

function real(file, platform) {
  if (platform !== 'win32') return null;
  try {
    return fs.realpathSync(file);
  } catch {
    return null;
  }
}

class KimiCu {
  constructor(executable = null, {
    env = process.env, platform = process.platform, accountHome = () => os.userInfo().homedir,
  } = {}) {
    this.explicit = executable;
    this.env = env;
    this.platform = platform;
    this.accountHome = accountHome;
  }

  candidates() {
    if (this.explicit) return [this.explicit];
    if (this.platform === 'win32') return windowsCandidates(this.env);
    if (this.platform === 'darwin') return [MAC_EXECUTABLE];
    return [];
  }

  // 每次现算：装好以后不重开 App 也认得出，装到哪个目录就注入哪个目录
  get executable() {
    const mode = this.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK;
    return this.candidates().find((file) => reachable(file, mode)) || null;
  }

  status() {
    return { installed: this.executable !== null };
  }

  // os.userInfo() 读的是账户本身，不看 HOME / USERPROFILE：后台的家指到别处就是隔离起的，
  // 不拉起这个账户装的 KimiCU（它带着这个账户给的屏幕录制、辅助功能授权）
  inAccountHome() {
    const home = this.platform === 'win32' ? this.env.USERPROFILE : this.env.HOME;
    if (!home) return true;
    let account;
    try {
      account = this.accountHome();
    } catch {
      return false;
    }
    return canonical(resolvedDirectory(home, this.platform), this.platform)
      === canonical(resolvedDirectory(account, this.platform), this.platform);
  }

  // 用户自己配过的 kimi-cu 是不是同一个程序：Windows 上大小写不分，旧的 KimiCU 目录
  // （迁移后是指向新目录的 junction）和新的 Kimi Computer Use 目录也算同一个
  matches(command) {
    if (typeof command !== 'string' || command === '') return false;
    const known = [this.executable, ...this.candidates()].filter(Boolean);
    if (known.some((file) => canonical(command, this.platform) === canonical(file, this.platform))) {
      return true;
    }
    const mine = real(command, this.platform);
    return mine !== null && known.some((file) => {
      const theirs = real(file, this.platform);
      return theirs !== null && canonical(mine, this.platform) === canonical(theirs, this.platform);
    });
  }
}

module.exports = KimiCu;
