const EXEC_CAPABILITIES = require('../runner-capabilities/exec');

class ExecRunner {
  static capabilities = EXEC_CAPABILITIES;
  static quotaProfile() { return { identity: null, billing: 'unknown' }; }
  static washProfile = require('./exec-wash').washProfile;
  sessionSpawnInput = require('./exec-wash').sessionSpawnInput;

  constructor(cfg) {
    this.cfg = cfg;
    this.persistent = this.constructor.capabilities.persistent;
  }

  buildSpawnArgs() {
    return { command: this.cfg.exec.command, args: [...(this.cfg.exec.args || [])] };
  }

  runTurn({ spawn, message, onSignal, onFailure, onWriteError, onPromptWritten }) {
    const { command, args } = this.buildSpawnArgs();
    const proc = spawn(command, args, {
      cwd: this.cfg.workDir,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const hard = setTimeout(() => {
      try { proc.kill('SIGTERM'); } catch {}
    }, this.cfg.turnHardMs);
    if (hard.unref) hard.unref();

    proc.stdout.on('data', (data) => {
      const text = data.toString();
      out += text;
      onSignal({ type: 'delta', text });
    });
    proc.stderr.on('data', (data) => { err += data.toString(); });
    proc.on('error', (error) => {
      clearTimeout(hard);
      onFailure(error, false);
    });
    proc.on('close', (code) => {
      clearTimeout(hard);
      if (code === 0) {
        onSignal({ type: 'done', text: out.trim(), sessionId: null, cost: 0 });
      } else {
        onFailure(new Error(`${command} exited ${code}: ${err.slice(0, 200)}`), true);
      }
    });

    // A command may exit without reading its input. The exit code in 'close' still
    // decides the turn, so EPIPE (EOF on Windows) is not a failure; unlistened, it
    // kills the backend.
    proc.stdin.on('error', (error) => {
      if (error.code !== 'EPIPE' && error.code !== 'EOF') onWriteError(error);
    });
    try {
      proc.stdin.write(message, ...(onPromptWritten ? [onPromptWritten] : []));
      proc.stdin.end();
    } catch (error) {
      onWriteError(error);
    }
  }
}

ExecRunner.window = require('./exec-window');
module.exports = ExecRunner;
