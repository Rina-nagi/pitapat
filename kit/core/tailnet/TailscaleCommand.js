const fs = require('node:fs');
const path = require('node:path');

const COMMAND_TIMEOUT_MS = 5000;
const FIXED_COMMAND_PATHS = Object.freeze([
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  '/opt/homebrew/bin/tailscale',
  '/usr/local/bin/tailscale',
]);

function windowsCommandCandidates(owner) {
  const fromPath = String(owner.pathEnv || '').split(path.delimiter)
    .filter(Boolean).map(directory => path.join(directory, 'tailscale.exe'));
  const programFiles = owner.programFiles || process.env.ProgramFiles;
  return programFiles
    ? [...fromPath, path.join(programFiles, 'Tailscale', 'tailscale.exe')]
    : fromPath;
}

function commandCandidates(owner) {
  if (owner.commandPath) return [owner.commandPath];
  if ((owner.platform || process.platform) === 'win32') return windowsCommandCandidates(owner);
  const fromPath = String(owner.pathEnv || '').split(path.delimiter)
    .filter(Boolean).map(directory => path.join(directory, 'tailscale'));
  return [...fromPath, ...FIXED_COMMAND_PATHS];
}

function findCommand(owner) {
  return commandCandidates(owner).find(candidate => {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }) || null;
}

function run(owner, args) {
  return new Promise((resolve, reject) => {
    owner.execFile(owner.commandPathResolved, args, {
      encoding: 'utf8',
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      env: { ...owner.env, TERM: owner.env.TERM || 'dumb' },
    }, (error, stdout = '', stderr = '') => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve(stdout);
    });
  });
}

const TailscaleCommand = Object.freeze({ COMMAND_TIMEOUT_MS, findCommand, run });
module.exports = TailscaleCommand;
