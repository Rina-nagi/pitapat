const { execFile, spawn } = require('node:child_process');

const INSTALL_URL = 'https://docs.anthropic.com/en/docs/claude-code/setup';

function stripAnsi(value) {
  return value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}

class ClaudeLogin {
  constructor({ locator, execFileImpl = execFile, spawnImpl = spawn, statusTimeoutMs = 10_000 }) {
    if (!locator || typeof locator.locate !== 'function') throw new TypeError('Claude locator is required');
    this.locator = locator;
    this.execFile = execFileImpl;
    this.spawn = spawnImpl;
    this.statusTimeoutMs = statusTimeoutMs;
    this.children = new Set();
    this.forceTimers = new Map();
    this.lifetime = new AbortController();
    this.closed = false;
  }

  _cancelled() {
    return Object.assign(new Error('Login cancelled.'), { code: 'login_cancelled' });
  }

  _throwIfStopped(signal) {
    if (this.closed || signal?.aborted) throw this._cancelled();
  }

  _releaseChild(child) {
    this.children.delete(child);
    const timer = this.forceTimers.get(child);
    if (timer) clearTimeout(timer);
    this.forceTimers.delete(child);
  }

  _trackChild(child) {
    if (!child?.once) return;
    this.children.add(child);
    child.once('close', () => this._releaseChild(child));
  }

  _terminateChild(child) {
    if (!this.children.has(child) || this.forceTimers.has(child)) return;
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
    const timer = setTimeout(() => {
      if (!this.children.has(child)) return;
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }, 500);
    if (timer.unref) timer.unref();
    this.forceTimers.set(child, timer);
  }

  _forceKillChild(child) {
    if (!this.children.has(child)) return;
    const timer = this.forceTimers.get(child);
    if (timer) clearTimeout(timer);
    this.forceTimers.delete(child);
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }

  _status(command, signal, configDir = null) {
    this._throwIfStopped(signal);
    return new Promise((resolve, reject) => {
      let settled = false;
      let child;
      const signals = new Set([signal, this.lifetime.signal].filter(Boolean));
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        for (const item of signals) item.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(value);
      };
      const abort = () => {
        this._terminateChild(child);
        finish(this._cancelled());
      };
      child = this.execFile(
        command,
        ['auth', 'status', '--json'],
        {
          encoding: 'utf8', timeout: this.statusTimeoutMs,
          ...(configDir ? { env: { ...process.env, CLAUDE_CONFIG_DIR: configDir } } : {}),
        },
        (_error, stdout) => {
          if (this.closed || signal?.aborted) return finish(this._cancelled());
          try {
            const status = JSON.parse(String(stdout || ''));
            const details = { loggedIn: Boolean(status.loggedIn) };
            for (const key of ['email', 'orgName', 'subscriptionType']) {
              if (typeof status[key] === 'string' && status[key].trim()) details[key] = status[key].trim();
            }
            finish(null, details);
          } catch {
            finish(null, { loggedIn: false });
          }
        },
      );
      this._trackChild(child);
      if (this.closed || [...signals].some(item => item.aborted)) abort();
      else for (const item of signals) item.addEventListener('abort', abort, { once: true });
    });
  }

  async provider(configDir = null) {
    const signal = this.lifetime.signal;
    const command = await this.locator.locate(signal);
    this._throwIfStopped(signal);
    const status = command ? await this._status(command, signal, configDir) : { loggedIn: false };
    this._throwIfStopped(signal);
    const visibleStatus = configDir ? status : { loggedIn: status.loggedIn };
    return {
      id: 'claude',
      name: 'Claude',
      authTypes: ['oauth'],
      installed: Boolean(command),
      ...visibleStatus,
      ...(command ? {} : { installUrl: INSTALL_URL }),
    };
  }

  _notInstalled() {
    return Object.assign(new Error('Claude Code is not installed.'), {
      code: 'claude_not_installed', installUrl: INSTALL_URL,
    });
  }

  async login(interaction, configDir = null) {
    this._throwIfStopped(interaction.signal);
    const command = await this.locator.locate(interaction.signal);
    this._throwIfStopped(interaction.signal);
    if (!command) throw this._notInstalled();
    const status = await this._status(command, interaction.signal, configDir);
    this._throwIfStopped(interaction.signal);
    if (status.loggedIn) {
      return {
        runner: 'claude', cliCommand: command,
        ...(configDir ? { claudeHome: configDir } : {}),
      };
    }

    await new Promise((resolve, reject) => {
      const child = this.spawn(command, ['auth', 'login'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        ...(configDir ? { env: { ...process.env, CLAUDE_CONFIG_DIR: configDir } } : {}),
      });
      this._trackChild(child);
      let settled = false;
      let urlSent = false;
      let promptSent = false;
      let output = '';
      const streamOutput = { stdout: '', stderr: '' };
      const promptController = new AbortController();
      let cancelled = false;

      const finish = (error) => {
        if (settled) return;
        settled = true;
        interaction.signal?.removeEventListener('abort', abort);
        this.lifetime.signal.removeEventListener('abort', abort);
        promptController.abort();
        if (error) reject(error);
        else resolve();
      };
      const abort = () => {
        cancelled = true;
        this._terminateChild(child);
      };
      const emitUrl = (allowStreamEnd = false) => {
        if (urlSent) return;
        const pattern = allowStreamEnd
          ? /https?:\/\/[^\s<>"']+(?=[\s<>"']|$)/
          : /https?:\/\/[^\s<>"']+(?=[\s<>"'])/;
        const url = Object.values(streamOutput)
          .map(value => value.match(pattern)?.[0])
          .find(Boolean);
        if (url) {
          urlSent = true;
          interaction.notify({ type: 'auth_url', url });
        }
      };
      const inspect = stream => chunk => {
        const text = stripAnsi(chunk.toString());
        streamOutput[stream] = (streamOutput[stream] + text).slice(-16_384);
        output = (output + text).slice(-16_384);
        emitUrl();
        if (!promptSent && /Paste code here/i.test(output)) {
          promptSent = true;
          interaction.prompt({
            type: 'manual_code',
            message: 'Paste the authorization code from the browser.',
            signal: promptController.signal,
          }).then((value) => {
            if (!settled) child.stdin.write(`${value}\n`);
          }, (error) => {
            cancelled = error?.code === 'login_cancelled' || error?.code === 'prompt_cancelled';
            this._terminateChild(child);
          });
        }
      };

      child.stdout.on('data', inspect('stdout'));
      child.stderr.on('data', inspect('stderr'));
      child.once('error', () => {
        this._releaseChild(child);
        finish(cancelled
          ? Object.assign(new Error('Login cancelled.'), { code: 'login_cancelled' })
          : new Error('Claude login process failed.'));
      });
      child.once('close', (code) => {
        emitUrl(true);
        if (cancelled || interaction.signal?.aborted) {
          finish(Object.assign(new Error('Login cancelled.'), { code: 'login_cancelled' }));
        } else {
          finish(code === 0 ? null : new Error('Claude login process failed.'));
        }
      });
      if (interaction.signal?.aborted || this.lifetime.signal.aborted) abort();
      else {
        interaction.signal?.addEventListener('abort', abort, { once: true });
        this.lifetime.signal.addEventListener('abort', abort, { once: true });
      }
    });
    return {
      runner: 'claude', cliCommand: command,
      ...(configDir ? { claudeHome: configDir } : {}),
    };
  }

  destroy() {
    if (this.closed) return;
    this.closed = true;
    this.lifetime.abort();
    for (const child of this.children) {
      this._forceKillChild(child);
    }
    this.locator.destroy?.();
  }
}

module.exports = ClaudeLogin;
