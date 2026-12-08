'use strict';

const childProcess = require('node:child_process');

const active = new Set();
process.once('exit', () => {
  for (const reader of active) reader.destroy();
});

class AcpContext {
  constructor({ runtime, proc, command, env, workDir, onSignal }) {
    const reader = runtime.createContext?.({ proc, command, onSignal,
      execFileImpl: (file, args, options, callback) => childProcess.execFile(
        file, args, { ...options, env, cwd: workDir }, callback,
      ) });
    if (!reader) return;
    active.add(reader);
    for (const event of ['exit', 'close', 'error']) proc.once(event, () => {
      active.delete(reader);
      reader.destroy();
    });
    return reader;
  }
}

module.exports = AcpContext;
