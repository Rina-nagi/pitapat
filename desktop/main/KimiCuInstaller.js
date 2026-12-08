const { spawn } = require('node:child_process');
const path = require('node:path');

const MAC_INSTALL_COMMAND = 'curl -fsSL https://cdn.kimi.com/kimi-computer-use/latest/setup_macos.sh | bash';
const WINDOWS_INSTALL_COMMAND = "Invoke-RestMethod 'https://cdn.kimi.com/kimi-computer-use-windows/latest/setup_windows.ps1' | Invoke-Expression";

function windowsPowerShell(env) {
  const root = env.SystemRoot || 'C:\\Windows';
  return path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

class KimiCuInstaller {
  constructor(run = spawn, { platform = process.platform, env = process.env } = {}) {
    this.run = run;
    this.platform = platform;
    this.env = env;
  }

  install() {
    if (this.platform === 'win32') return this._installOnWindows();
    return new Promise((resolve, reject) => {
      const child = this.run('/usr/bin/osascript', [
        '-e',
        `tell application "Terminal" to do script "${MAC_INSTALL_COMMAND}"`,
      ], { stdio: 'ignore' });
      child.once('error', reject);
      child.once('close', (code) => {
        if (code === 0) resolve({ opened: true });
        else reject(new Error(`failed to open KimiCU installer terminal (osascript exited ${code})`));
      });
    });
  }

  // 开一个看得见的 PowerShell 窗口：Node 给子进程的 stdout/stderr 永远是管道或 NUL，
  // 直接起 powershell.exe 会得到一扇什么都不显示的空窗（也不是后台装，是白装一扇窗）。
  // 交给 cmd 的 start：它给 powershell 开自己的控制台、不接管它的输出。命令照官方那条原样。
  // cmd 自己藏起来（windowsHide），不然台面上会先闪一下 cmd 的窗口。
  _installOnWindows() {
    const powershell = windowsPowerShell(this.env);
    const command = `start "" "${powershell}" -NoProfile -ExecutionPolicy Bypass -Command "${WINDOWS_INSTALL_COMMAND}"`;
    const cmd = this.env.ComSpec || path.win32.join(this.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
    return new Promise((resolve, reject) => {
      const child = this.run(cmd, ['/d', '/s', '/c', command], {
        stdio: 'ignore',
        windowsHide: true,
        windowsVerbatimArguments: true,
      });
      child.once('error', () => reject(new Error('未能打开 PowerShell 窗口，请重试。')));
      child.once('close', (code) => {
        if (code === 0) resolve({ opened: true });
        else reject(new Error('未能打开 PowerShell 窗口，请重试。'));
      });
    });
  }
}

module.exports = KimiCuInstaller;
