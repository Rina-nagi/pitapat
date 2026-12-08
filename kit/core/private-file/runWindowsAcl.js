const childProcess = require('node:child_process');
const path = require('node:path');
const parseWindowsAcl = require('./parseWindowsAcl');
const privateFileSids = require('./privateFileSids');
const windowsAclScript = require('./windowsAclScript');

function runWindowsAcl(operation, files, environment) {
  const root = environment.SystemRoot || environment.windir || environment.WINDIR;
  if (!root || !path.win32.isAbsolute(root)) throw new Error('SystemRoot is unavailable');
  const powershell = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = childProcess.spawnSync(powershell, [
    '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(windowsAclScript(), 'utf16le').toString('base64'),
  ], {
    env: {
      ...environment,
      MOUSECREW_PRIVATE_ACTION: operation,
      MOUSECREW_PRIVATE_PATHS: files.map(file => Buffer.from(file, 'utf8').toString('base64')).join('\n'),
      MOUSECREW_PRIVATE_SIDS: privateFileSids('CURRENT').join('\n'),
    },
    encoding: 'utf8', windowsHide: true, timeout: 20000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
  });
  if (result.error || result.status !== 0 || result.signal) throw new Error('Windows ACL tool did not complete');
  return parseWindowsAcl(result.stdout, files);
}

module.exports = runWindowsAcl;
