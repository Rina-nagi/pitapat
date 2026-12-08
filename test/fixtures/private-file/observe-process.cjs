const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');

fs.writeFileSync(`${process.env.CHECK_PRIVATE_ACL_METRICS}.environment.json`, JSON.stringify({
  systemRoot: process.env.SystemRoot, userProfile: process.env.USERPROFILE,
  home: process.env.HOME, homedir: os.homedir(), localAppData: process.env.LOCALAPPDATA,
}), { mode: 0o600 });

const original = childProcess.spawnSync;
childProcess.spawnSync = function (...args) {
  const startedAt = performance.now();
  const result = original(...args);
  const environment = args[2]?.env;
  if (environment?.MOUSECREW_PRIVATE_ACTION) {
    fs.appendFileSync(process.env.CHECK_PRIVATE_ACL_METRICS, JSON.stringify({
      operation: environment.MOUSECREW_PRIVATE_ACTION,
      files: environment.MOUSECREW_PRIVATE_PATHS.split('\n').length,
      milliseconds: performance.now() - startedAt,
      exitCode: result.status,
    }) + '\n', { mode: 0o600 });
  }
  return result;
};
