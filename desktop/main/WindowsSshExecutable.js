const fs = require('node:fs');
const path = require('node:path');

function WindowsSshExecutable(env) {
  const root = Object.entries(env).find(([key]) => key.toUpperCase() === 'SYSTEMROOT')?.[1];
  if (root) {
    const candidate = path.win32.join(root, 'System32', 'OpenSSH', 'ssh.exe');
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  throw new Error('找不到可执行的 SSH 程序');
}

module.exports = WindowsSshExecutable;
