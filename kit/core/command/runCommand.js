const { execFile } = require('node:child_process');

function commandError(message, code) {
  return Object.assign(new Error(message), { code });
}

function processError(error, stdout, stderr) {
  if (Number.isInteger(error.code)) error.exitCode = error.code;
  if (error.code == null) error.code = error.killed ? 'ETIMEDOUT' : 'CHILD_SIGNAL';
  return Object.assign(error, { stdout, stderr });
}

async function runCommand(command, args, { timeout, cwd, env, maxBuffer, input, signal } = {}) {
  if (!Number.isInteger(timeout) || timeout <= 0 || timeout > 2 ** 31 - 1) {
    throw commandError('Command requires a positive timeout in milliseconds', 'INVALID_TIMEOUT');
  }
  if (signal?.aborted) throw commandError('The operation was aborted', 'ABORT_ERR');
  if (input !== undefined && typeof input !== 'string' && !(input instanceof Uint8Array)) {
    throw commandError('Command input must be text or bytes', 'INVALID_INPUT');
  }
  return new Promise((resolve, reject) => {
    let inputError;
    const child = execFile(command, args, {
      encoding: 'utf8', timeout, cwd, env, signal, killSignal: 'SIGKILL', windowsHide: true,
      ...(maxBuffer === undefined ? {} : { maxBuffer }),
    }, (error, stdout, stderr) => {
      if (inputError) reject(processError(inputError, stdout, stderr));
      else if (error) reject(processError(error, stdout, stderr));
      else resolve({ stdout, stderr });
    });
    child.stdin.on('error', (error) => {
      if (error.code === 'EPIPE' || error.code === 'EOF') return;
      inputError = error;
      child.kill('SIGKILL');
    });
    child.stdin.end(input);
  });
}

module.exports = runCommand;
