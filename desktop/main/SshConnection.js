const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const assessBackend = require('./assessBackend');
const PhoneServe = require('./PhoneServe');
const startFailure = require('./startFailure');
const WindowsSshExecutable = require('./WindowsSshExecutable');
const WindowsListenAvailable = require('./WindowsListenAvailable');
const sshOfflineReason = require('./sshOfflineReason');

const FILE_LIMIT = 32 * 1024;
const MASTER_WAIT_MS = 8_000;
const MASTER_POLL_MS = 100;
const MAX_FORWARD_ATTEMPTS = 3;
const SERVICE_UNIT = 'mousecrew-server.service';
const RUNTIME_FILE = '~/.config/mousecrew/server.json';
const START_FAILURE_DIR = '$HOME/.config/mousecrew';
const START_FAILURE_FILE = `${START_FAILURE_DIR}/last-start-failure.json`;
const LOG_LINES = startFailure.LOG_LINES;
const JOURNAL_LINES = 30;
const LINE_LIMIT = 2_000;
const CONTROL_STATES = new Set(['backend_down', 'ready']);

function connectionError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function shellLiteral(value) {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function sshExecutable(searchPath) {
  for (const directory of String(searchPath || '').split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.resolve(directory, 'ssh');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  throw new Error('找不到可执行的 SSH 程序');
}

function cleanCapabilities(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(item => typeof item === 'string'))];
}

function outputLines(source, count) {
  const lines = String(source).split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.slice(-count).map(line => line.replace(/\r$/, '').slice(0, LINE_LIMIT));
}

function boundedLineCollector(count, limit) {
  const decoder = new StringDecoder('utf8');
  const lines = [];
  let current = '';
  let currentLength = 0;
  let pending = false;

  const retain = (text) => {
    if (!text) return;
    pending = true;
    if (currentLength >= limit) return;
    for (const character of text) {
      if (currentLength >= limit) break;
      current += character;
      currentLength += 1;
    }
  };
  const complete = () => {
    lines.push(current.endsWith('\r') ? current.slice(0, -1) : current);
    if (lines.length > count) lines.shift();
    current = '';
    currentLength = 0;
    pending = false;
  };
  const write = (text) => {
    let start = 0;
    for (;;) {
      const newline = text.indexOf('\n', start);
      if (newline === -1) {
        retain(text.slice(start));
        return;
      }
      retain(text.slice(start, newline));
      complete();
      start = newline + 1;
    }
  };

  return {
    write(chunk) { write(decoder.write(chunk)); },
    end() {
      write(decoder.end());
      if (pending) complete();
      return lines.length ? `${lines.join('\n')}\n` : '';
    },
  };
}

function failureDetail(result) {
  const line = String(result.stderr || result.stdout || '').split(/\r?\n/, 1)[0];
  return line.slice(0, 200) || 'systemd 命令执行失败';
}

class SshConnection {
  constructor({
    id,
    sshTarget,
    socketDir,
    requiredCapabilities,
    spawn: spawnProcess = spawn,
    findOpenPort,
    fetch: fetchRequest = fetch,
    onChange,
    now = Date.now,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    retryBaseMs = 1_000,
    monitorMs = 5_000,
    platform = process.platform,
    windowsSshExecutable = WindowsSshExecutable,
  }) {
    if (typeof id !== 'string' || !id) throw new TypeError('id is required');
    if (typeof sshTarget !== 'string' || !sshTarget) throw new TypeError('sshTarget is required');
    if (typeof socketDir !== 'string' || !socketDir) throw new TypeError('socketDir is required');
    if (typeof findOpenPort !== 'function') throw new TypeError('findOpenPort is required');
    if (typeof onChange !== 'function') throw new TypeError('onChange is required');
    if (!Array.isArray(requiredCapabilities)) throw new TypeError('requiredCapabilities is required');
    fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(socketDir, 0o700);
    this.id = id;
    this.sshTarget = sshTarget;
    this.sshPath = process.env.PATH;
    this.platform = platform;
    this.sshExecutable = platform === 'win32' ? windowsSshExecutable(process.env) : sshExecutable(this.sshPath);
    this.socketPath = `${socketDir}/${crypto.createHash('sha256').update(id).digest('hex').slice(0, 20)}.sock`;
    this.requiredCapabilities = [...requiredCapabilities];
    this.spawn = spawnProcess;
    this.findOpenPort = findOpenPort;
    this.fetch = fetchRequest;
    this.onChange = onChange;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.retryBaseMs = retryBaseMs;
    this.monitorMs = monitorMs;
    this.state = {
      state: 'connecting', stage: 'ssh', reason: null, detail: null, retryAt: null,
      version: null, capabilities: [], missing: [],
      backendProtocol: null, protocolGap: null, unknownCapabilities: [],
    };
    this.master = null;
    this.processes = new Map();
    this.currentRun = null;
    this.startOperation = null;
    this.refreshOperation = null;
    this.startPromise = null;
    this.refreshPromise = null;
    this.backendRestartPromise = null;
    this.stopPromise = null;
    this.retryTimer = null;
    this.monitorTimer = null;
    this.retryAttempt = 0;
    this.localPort = null;
    this.remotePort = null;
    this.forwardSpec = null;
    this.windowsForward = null;
    this.token = null;
    this.stopped = false;
  }

  device() {
    return {
      state: this.state.state,
      stage: this.state.stage,
      reason: this.state.reason,
      detail: this.state.detail,
      retryAt: this.state.retryAt,
      version: this.state.version,
      capabilities: [...this.state.capabilities],
      missing: [...this.state.missing],
      backendProtocol: this.state.backendProtocol,
      protocolGap: this.state.protocolGap,
      unknownCapabilities: [...this.state.unknownCapabilities],
      homeBridge: this.state.homeBridge ?? null,
    };
  }

  connection() {
    if (this.state.state !== 'ready' || !this.localPort || !this.token) {
      throw connectionError('device_offline', '这台设备还没有连接好');
    }
    return { baseUrl: `http://127.0.0.1:${this.localPort}`, token: this.token };
  }

  terminal(cwd) {
    this._control();
    return {
      executable: this.sshExecutable,
      environmentPath: this.sshPath,
      args: [
        ...this._borrowArgs(['-tt']),
        cwd ? `cd -- ${shellLiteral(cwd)} && exec "$SHELL" -l` : 'exec "$SHELL" -l',
      ],
    };
  }

  installationTransport() {
    const control = this._control();
    return {
      executable: this.sshExecutable,
      environmentPath: this.sshPath,
      args: this._borrowArgs(),
      target: this.sshTarget,
      isCurrent: () => this._isCurrent(control.run) && this.master === control.master,
      terminate: child => this._terminate(child),
      spawn: (executable, args, options) => {
        this._assertControl(control);
        const child = this.spawn(executable, args, options);
        this._track(control.run, child);
        return child;
      },
    };
  }

  _control() {
    const run = this.currentRun;
    const master = this.master;
    if (!CONTROL_STATES.has(this.state.state) || !this._isCurrent(run) || !master) {
      throw connectionError('device_offline', '这台设备还没有连接好');
    }
    return { run, master };
  }

  _assertControl(control) {
    if (!this._isCurrent(control.run) || this.master !== control.master) {
      throw connectionError('device_offline', '这台设备还没有连接好');
    }
  }

  async _controlCommand(control, command, limit, lineBounds, timeoutMs) {
    this._assertControl(control);
    const result = await this._run(
      control.run, [...this._borrowArgs(), command], limit, lineBounds, undefined, timeoutMs,
    );
    this._assertControl(control);
    return result;
  }

  async _serviceLoad(control) {
    const result = await this._controlCommand(
      control, `systemctl --user show ${SERVICE_UNIT} -p LoadState`, FILE_LIMIT, null, null,
    );
    if (result.code !== 0 || result.tooLarge) return { state: 'unknown', result };
    if (/(?:^|\n)LoadState=not-found(?:\n|$)/.test(result.stdout)) {
      return { state: 'not_installed', result };
    }
    if (/(?:^|\n)LoadState=loaded(?:\n|$)/.test(result.stdout)) {
      return { state: 'installed', result };
    }
    return { state: 'unknown', result };
  }

  async _restartBackend(control) {
    const service = await this._serviceLoad(control);
    if (service.state === 'not_installed') return { ok: false, reason: 'not_a_service' };
    if (service.state !== 'installed') {
      return { ok: false, reason: 'restart_failed', detail: failureDetail(service.result) };
    }
    for (const action of ['reset-failed', 'restart']) {
      const result = await this._controlCommand(
        control, `systemctl --user ${action} ${SERVICE_UNIT}`, FILE_LIMIT, null, null,
      );
      if (result.code !== 0 || result.tooLarge) {
        return { ok: false, reason: 'restart_failed', detail: failureDetail(result) };
      }
    }
    const activeRefresh = this.refreshOperation?.run === control.run
      ? this.refreshOperation.promise : null;
    if (activeRefresh) await activeRefresh;
    this._assertControl(control);
    await this._refreshOnce(true, control.run);
    this._assertControl(control);
    return { ok: true };
  }

  restartBackend() {
    if (this.backendRestartPromise) {
      return Promise.resolve({ ok: false, reason: 'already_restarting' });
    }
    const control = this._control();
    let operation;
    operation = this._restartBackend(control).finally(() => {
      if (this.backendRestartPromise === operation) this.backendRestartPromise = null;
    });
    this.backendRestartPromise = operation;
    return operation;
  }

  async backendTail() {
    const control = this._control();
    const runtime = await this._runtimeRecord(control.run);
    this._assertControl(control);
    const failure = this.state.state === 'ready'
      ? null : await this._startFailureRecord(control.run);
    this._assertControl(control);
    let log;
    if (runtime.state === 'missing') {
      log = { unavailable: 'no_runtime_record' };
    } else if (runtime.state !== 'ok' || typeof runtime.value.logFile !== 'string'
        || !runtime.value.logFile) {
      log = { unavailable: 'read_failed' };
    } else {
      const result = await this._controlCommand(
        control,
        `tail -n ${LOG_LINES} -- ${shellLiteral(runtime.value.logFile)}`,
        FILE_LIMIT,
        { count: LOG_LINES, limit: LINE_LIMIT }, null,
      );
      log = result.code === 0 && !result.tooLarge
        ? { lines: outputLines(result.stdout, LOG_LINES) }
        : { unavailable: 'read_failed' };
    }

    const loaded = await this._serviceLoad(control);
    let service;
    if (loaded.state === 'not_installed') {
      service = { state: 'not_installed' };
    } else if (loaded.state !== 'installed') {
      service = { state: 'unknown' };
    } else {
      const result = await this._controlCommand(
        control,
        `journalctl --user -u ${SERVICE_UNIT} -n ${JOURNAL_LINES} --no-pager -o short-iso`,
        FILE_LIMIT,
        { count: JOURNAL_LINES, limit: LINE_LIMIT }, null,
      );
      service = {
        state: 'installed',
        journal: result.code === 0 && !result.tooLarge
          ? { lines: outputLines(result.stdout, JOURNAL_LINES) }
          : { unavailable: 'read_failed' },
      };
    }
    return { log, service, startFailure: failure };
  }

  _isCurrent(run) {
    return !this.stopped && this.currentRun === run;
  }

  _set(changes) {
    this.state = { ...this.state, ...changes };
    this.onChange(this.device());
  }

  _setFor(run, changes) {
    if (!this._isCurrent(run)) return false;
    this._set(changes);
    return true;
  }

  _stage(run, stage) {
    return this._setFor(run, {
      state: 'connecting', stage, reason: null, detail: null, retryAt: null,
    });
  }

  _baseOptions(master) {
    if (this.platform === 'win32') return [
      '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8',
      '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2',
      '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
    ];
    return [
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=8',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=2',
      '-o', `ControlMaster=${master ? 'yes' : 'no'}`,
      '-o', `ControlPath=${this.socketPath}`,
    ];
  }

  _borrowArgs(extra = []) {
    return [...this._baseOptions(false), ...extra, '--', this.sshTarget];
  }

  _track(run, child, master = false) {
    this.processes.set(child, { run, master });
    child.once('close', () => this.processes.delete(child));
  }

  _run(run, args, limit, lineBounds, input, timeoutMs) {
    if (!this._isCurrent(run)) {
      return Promise.resolve({ code: 255, stdout: '', stderr: '', tooLarge: false, aborted: true });
    }
    return new Promise((resolve) => {
      let child;
      try {
        child = this.spawn(this.sshExecutable, args, {
          shell: false,
          stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        });
      } catch {
        resolve({ code: 255, stdout: '', stderr: '', tooLarge: false, aborted: false });
        return;
      }
      this._track(run, child);
      if (input !== undefined) {
        child.stdin.on('error', () => {});
        child.stdin.end(input);
      }
      let stdout = '';
      let stderr = '';
      let tooLarge = false;
      let settled = false;
      let timedOut = false;
      let timer = null;
      const lineOutput = lineBounds
        ? boundedLineCollector(lineBounds.count, lineBounds.limit) : null;
      const collect = (current, chunk) => {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = Math.max(0, (limit + 1) - Buffer.byteLength(current));
        const next = current + bytes.subarray(0, remaining).toString();
        if (bytes.length > remaining || Buffer.byteLength(next) > limit) {
          tooLarge = true;
          child.kill?.('SIGTERM');
        }
        return next;
      };
      child.stdout?.on('data', chunk => {
        if (lineOutput) lineOutput.write(chunk);
        else stdout = collect(stdout, chunk);
      });
      child.stderr?.on('data', chunk => { stderr = collect(stderr, chunk); });
      child.once('error', () => {
        if (settled) return;
        settled = true;
        if (timer) this.clearTimer(timer);
        resolve({ code: timedOut ? 124 : 255, stdout: '', stderr: '', tooLarge: false, aborted: false });
      });
      child.once('close', (code) => {
        if (settled) return;
        settled = true;
        if (timer) this.clearTimer(timer);
        if (lineOutput) stdout = lineOutput.end();
        resolve({ code: timedOut ? 124 : (code ?? 255), stdout, stderr, tooLarge, aborted: false });
      });
      if (timeoutMs !== null) {
        timer = this.setTimer(() => {
          timedOut = true;
          void this._terminate(child);
        }, timeoutMs);
        timer?.unref?.();
      }
    });
  }

  _delay(milliseconds) {
    return new Promise(resolve => {
      const timer = this.setTimer(resolve, milliseconds);
      timer?.unref?.();
    });
  }

  async _terminate(child) {
    if (!child) return;
    let closed = false;
    let finish;
    const finished = new Promise(resolve => { finish = resolve; });
    const onClose = () => {
      closed = true;
      finish();
    };
    child.once('close', onClose);
    try { child.kill?.('SIGTERM'); } catch {}
    await Promise.race([this._delay(250), finished]);
    if (!closed) {
      try { child.kill?.('SIGKILL'); } catch {}
      await finished;
    }
    child.removeListener('close', onClose);
  }

  _launchMaster(run) {
    run.masterClosed = false;
    run.masterReady = false;
    run.masterStderr = '';
    run.intentionalMaster = false;
    let child;
    try {
      const args = this.platform === 'win32'
        ? [...this._baseOptions(false), '-v', '-N', '--', this.sshTarget]
        : [...this._baseOptions(true), '-o', 'ControlPersist=no', '-N', '--', this.sshTarget];
      child = this.spawn(this.sshExecutable, args, {
        shell: false,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch {
      run.masterClosed = true;
      return;
    }
    this._track(run, child, true);
    this.master = child;
    child.stderr?.on('data', chunk => {
      if (Buffer.byteLength(run.masterStderr) <= FILE_LIMIT) run.masterStderr += chunk.toString();
    });
    child.once('error', () => {
      if (this.master !== child) return;
      run.masterClosed = true;
    });
    child.once('close', () => {
      const current = this.master === child;
      if (current) this.master = null;
      run.masterClosed = true;
      fs.rmSync(this.socketPath, { force: true });
      if (!run.intentionalMaster && run.masterReady && this._isCurrent(run)) this._drop(run);
    });
  }

  async _waitForMaster(run) {
    const deadline = this.now() + MASTER_WAIT_MS;
    let last = { stderr: '' };
    while (this._isCurrent(run) && !run.masterClosed && this.now() < deadline) {
      if (this.platform === 'win32') {
        if (/Entering interactive session/i.test(run.masterStderr)) {
          run.masterReady = true;
          return { ok: true, stderr: '' };
        }
        await this._delay(MASTER_POLL_MS);
        continue;
      }
      last = await this._run(run, this._borrowArgs(['-O', 'check']), FILE_LIMIT, null, undefined, null);
      if (!this._isCurrent(run)) return { ok: false, stderr: '' };
      if (last.code === 0) {
        run.masterReady = true;
        return { ok: true, stderr: '' };
      }
      if (!run.masterClosed) await this._delay(MASTER_POLL_MS);
    }
    return { ok: false, stderr: `${run.masterStderr}\n${last.stderr}` };
  }

  _scheduleRetry(reason, detail) {
    if (this.stopped) return;
    const automatic = reason !== 'needs_key' && reason !== 'unknown_host';
    let retryAt = null;
    if (automatic) {
      const delay = Math.min(this.retryBaseMs * (2 ** this.retryAttempt), 60_000);
      this.retryAttempt += 1;
      retryAt = new Date(this.now() + delay).toISOString();
      if (this.retryTimer) this.clearTimer(this.retryTimer);
      let timer;
      timer = this.setTimer(() => {
        if (this.retryTimer !== timer || this.stopped) return;
        this.retryTimer = null;
        this.start();
      }, delay);
      this.retryTimer = timer;
      timer?.unref?.();
    }
    this._set({
      state: 'offline', stage: null, reason, detail, retryAt,
      version: null, capabilities: [], missing: [],
    });
  }

  _drop(run) {
    if (!this._isCurrent(run)) return;
    this.currentRun = null;
    this._clearMonitor();
    for (const [child, owner] of this.processes) {
      if (owner.run === run && !owner.master) child.kill?.('SIGTERM');
    }
    this.localPort = null;
    this.remotePort = null;
    this.forwardSpec = null;
    this.token = null;
    this._scheduleRetry('dropped', '与这台设备的 SSH 连接断开了');
  }

  async _read(run, command) {
    const result = await this._run(run, [...this._borrowArgs(), command], FILE_LIMIT, null, undefined, null);
    if (!this._isCurrent(run) || result.code !== 0 || result.tooLarge) return null;
    return result.stdout;
  }

  async _startFailureRecord(run) {
    const command = [
      'config_dir="$HOME/.config"',
      `failure_dir="${START_FAILURE_DIR}"`,
      `failure_file="${START_FAILURE_FILE}"`,
      'if [ ! -d "$HOME" ] || [ ! -x "$HOME" ]; then exit 45; fi',
      'if [ ! -e "$config_dir" ]; then exit 44; fi',
      'if [ ! -d "$config_dir" ] || [ ! -x "$config_dir" ]; then exit 45; fi',
      'if [ ! -e "$failure_dir" ]; then exit 44; fi',
      'if [ ! -d "$failure_dir" ] || [ ! -x "$failure_dir" ]; then exit 45; fi',
      'if [ ! -e "$failure_file" ]; then exit 44; fi',
      'if [ ! -f "$failure_file" ] || [ ! -r "$failure_file" ]; then exit 45; fi',
      `head -c ${startFailure.MAX_BYTES + 1} -- "$failure_file"`,
    ].join('; ');
    const result = await this._run(
      run, [...this._borrowArgs(), command], startFailure.MAX_BYTES, null, undefined, null,
    );
    if (!this._isCurrent(run)) return { unavailable: true };
    if (result.code === 44 && !result.tooLarge) return null;
    if (result.code !== 0 || result.tooLarge) return { unavailable: true };
    return startFailure(result.stdout);
  }

  async _runtimeRecord(run) {
    const result = await this._run(run, [
      ...this._borrowArgs(),
      `if [ ! -f ${RUNTIME_FILE} ]; then exit 44; fi; head -c ${FILE_LIMIT + 1} ${RUNTIME_FILE}`,
    ], FILE_LIMIT, null, undefined, null);
    if (!this._isCurrent(run)) return { state: 'read_failed' };
    if (result.code === 44 && !result.tooLarge) return { state: 'missing' };
    if (result.code !== 0 || result.tooLarge) return { state: 'read_failed' };
    try {
      const value = JSON.parse(result.stdout);
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return { state: 'read_failed' };
      }
      return { state: 'ok', value };
    } catch {
      return { state: 'read_failed' };
    }
  }

  async _metadata(run) {
    if (this.platform === 'win32') run.metadataAt = this.now();
    const runtime = await this._runtimeRecord(run);
    if (!this._isCurrent(run) || runtime.state !== 'ok') return null;
    const server = runtime.value;
    if (!Number.isInteger(server.port) || server.port < 1 || server.port > 65535
        || typeof server.tokenFile !== 'string' || !server.tokenFile) return null;
    const tokenSource = await this._read(
      run, `head -c ${FILE_LIMIT + 1} -- ${shellLiteral(server.tokenFile)}`,
    );
    if (!this._isCurrent(run) || tokenSource === null) return null;
    let tokenRecord;
    try {
      tokenRecord = JSON.parse(tokenSource);
    } catch {
      return null;
    }
    if (!tokenRecord || typeof tokenRecord.token !== 'string' || !tokenRecord.token) return null;
    this.runtime = { port: server.port, logFile: typeof server.logFile === 'string' ? server.logFile : null };
    return { port: server.port, token: tokenRecord.token };
  }

  async tailscale(action, port, targetPort) {
    const validPort = value => Number.isInteger(value) && value > 0 && value <= 65535;
    let command;
    if (action === 'status' && port === null && targetPort === null) {
      command = 'tailscale status --json';
    } else if (action === 'serve-status' && port === null && targetPort === null) {
      command = 'tailscale serve status --json';
    } else if (action === 'on' && validPort(port) && validPort(targetPort)) {
      command = `tailscale serve --bg --https=${port} http://127.0.0.1:${targetPort}`;
    } else if (action === 'off' && validPort(port) && targetPort === null) {
      command = `tailscale serve --https=${port} off`;
    } else {
      throw new TypeError('Tailscale 命令或端口无效');
    }
    return this._controlCommand(this._control(), command, FILE_LIMIT, null, PhoneServe.COMMAND_TIMEOUT_MS);
  }

  listeningPorts() {
    return this._controlCommand(this._control(), 'ss -H -lnt', FILE_LIMIT, null, PhoneServe.COMMAND_TIMEOUT_MS);
  }

  hubRuntime() {
    this._control();
    return { ...this.runtime };
  }

  async readFile(file) {
    const control = this._control();
    const target = shellLiteral(file);
    const result = await this._controlCommand(control,
      `if [ -f ${target} ]; then head -c ${FILE_LIMIT + 1} -- ${target}; elif [ -e ${target} ]; then exit 45; else exit 44; fi`, FILE_LIMIT, null, null);
    if (result.code === 44) return null;
    if (result.code !== 0 || result.tooLarge) throw connectionError('write_failed', '读不到那台设备的家配置');
    return result.stdout;
  }

  async writeFile(file, content) {
    const control = this._control();
    const command = content === null ? `rm -f -- ${shellLiteral(file)}`
      : `umask 077; file=${shellLiteral(file)}; tmp=$(mktemp "\${file}.XXXXXX") || exit 1; trap 'rm -f -- "$tmp"' EXIT; cat > "$tmp" && chmod 600 "$tmp" && mv -f -- "$tmp" "$file"`;
    const result = await this._run(control.run, [...this._borrowArgs(), command], FILE_LIMIT, null, content === null ? undefined : content, null);
    this._assertControl(control);
    if (result.code !== 0 || result.tooLarge) throw connectionError('write_failed', '没能写入那台设备的家配置');
  }

  async _openWindowsForward(run, direction, spec, host, port) {
    if (!this._isCurrent(run)) return null;
    if (direction === 'L' && !await WindowsListenAvailable(host, port)) return null;
    if (!this._isCurrent(run)) return null;
    return new Promise(resolve => {
      let child;
      try {
        child = this.spawn(this.sshExecutable, this._borrowArgs([
          '-v', '-N', '-o', 'ExitOnForwardFailure=yes', `-${direction}`, spec,
        ]), { shell: false, stdio: ['ignore', 'ignore', 'pipe'] });
      } catch {
        resolve(null);
        return;
      }
      this._track(run, child);
      let output = '';
      let settled = false;
      const finish = value => {
        if (settled) return;
        settled = true;
        this.clearTimer(timer);
        resolve(value);
      };
      const timer = this.setTimer(() => {
        child.kill?.('SIGTERM');
        finish(null);
      }, MASTER_WAIT_MS);
      timer?.unref?.();
      child.stderr?.on('data', chunk => {
        output = (output + chunk.toString()).slice(-FILE_LIMIT);
        // 「Local forwarding listening on …」在 OpenSSH 里打在 bind() 之前，拿它当开好了会早几毫秒；
        // 监听成功以后 ssh 才建监听 channel（channels.c：listen 之后 channel_new）。那一行 9.2 起才带类型名
        // （「new port-listener [port listener]」），Windows 自带的 8.x 打「new [port listener]」，两种都要认。
        const ready = direction === 'L' ? /channel \d+: new (?:port-listener )?\[port listener\]/i : /remote forward success/i;
        if (ready.test(output) && this._isCurrent(run)) finish(child);
      });
      child.once('error', () => finish(null));
      child.once('close', () => finish(null));
    });
  }

  async openForward(direction, listenPort, targetPort) {
    if (!['L', 'R'].includes(direction) || ![listenPort, targetPort].every(port => Number.isInteger(port) && port > 0 && port <= 65535)) {
      throw connectionError('tunnel_failed', '隧道端口无效');
    }
    const control = this._control();
    const spec = `127.0.0.1:${listenPort}:127.0.0.1:${targetPort}`;
    if (this.platform === 'win32') {
      const child = await this._openWindowsForward(control.run, direction, spec, '127.0.0.1', listenPort);
      this._assertControl(control);
      if (!child) throw connectionError('tunnel_failed', '没能建立 SSH 隧道');
      return { ...control, direction, spec, child };
    }
    const result = await this._run(control.run, this._borrowArgs([
      '-o', 'ExitOnForwardFailure=yes', '-O', 'forward', `-${direction}`, spec,
    ]), FILE_LIMIT, null, undefined, null);
    this._assertControl(control);
    if (result.code !== 0) throw connectionError('tunnel_failed', '没能建立 SSH 隧道');
    return { ...control, direction, spec };
  }

  forwardActive(forward) {
    return this._isCurrent(forward.run) && this.master === forward.master
      && (this.platform !== 'win32' || (forward.children
        ? forward.children.every(child => this.processes.has(child)) : this.processes.has(forward.child)));
  }

  async closeForward(forward) {
    if (!this.forwardActive(forward)) return;
    if (this.platform === 'win32') {
      await this._terminate(forward.child);
      return;
    }
    const result = await this._run(forward.run, this._borrowArgs(['-O', 'cancel', `-${forward.direction}`, forward.spec]), FILE_LIMIT, null, undefined, null);
    if (result.code !== 0 && this._isCurrent(forward.run) && this.master === forward.master) {
      throw connectionError('tunnel_failed', '没能撤销 SSH 隧道');
    }
  }

  async openLocalForward(port) {
    const control = this._control();
    const specs = [`127.0.0.1:${port}:127.0.0.1:${port}`, `[::1]:${port}:127.0.0.1:${port}`];
    const opened = [];
    if (this.platform === 'win32') {
      for (const [index, spec] of specs.entries()) {
        const child = await this._openWindowsForward(control.run, 'L', spec, index === 0 ? '127.0.0.1' : '::1', port);
        if (!this._isCurrent(control.run) || this.master !== control.master || !child) {
          await Promise.all(opened.filter(item => this.processes.has(item)).map(item => this._terminate(item)));
          throw connectionError('forward_failed', `无法转发端口 ${port}`);
        }
        opened.push(child);
      }
      return { ...control, children: opened };
    }
    for (const spec of specs) {
      const result = await this._run(control.run, this._borrowArgs([
        '-o', 'ExitOnForwardFailure=yes', '-O', 'forward', '-L', spec,
      ]), FILE_LIMIT, null, undefined, null);
      this._assertControl(control);
      if (result.code !== 0) {
        const remaining = [];
        for (const previous of opened) {
          const canceled = await this._run(control.run, this._borrowArgs(['-O', 'cancel', '-L', previous]), FILE_LIMIT, null, undefined, null);
          if (canceled.code !== 0) remaining.push(previous);
        }
        const error = connectionError('forward_failed', `无法转发端口 ${port}`);
        if (remaining.length && this._isCurrent(control.run) && this.master === control.master) {
          error.forward = { ...control, specs: remaining };
        }
        throw error;
      }
      opened.push(spec);
    }
    return { ...control, specs };
  }

  async closeLocalForward(forward) {
    if (!this._isCurrent(forward.run) || this.master !== forward.master) return;
    if (this.platform === 'win32') {
      await Promise.all(forward.children.filter(child => this.processes.has(child)).map(child => this._terminate(child)));
      return;
    }
    while (forward.specs.length) {
      const result = await this._run(forward.run, this._borrowArgs([
        '-O', 'cancel', '-L', forward.specs[0],
      ]), FILE_LIMIT, null, undefined, null);
      if (!this._isCurrent(forward.run) || this.master !== forward.master) return;
      if (result.code !== 0) throw connectionError('forward_failed', '无法撤销端口转发');
      forward.specs.shift();
    }
  }

  async _forward(run, remotePort) {
    for (let attempt = 0; attempt < MAX_FORWARD_ATTEMPTS; attempt += 1) {
      const localPort = await this.findOpenPort();
      if (!this._isCurrent(run)) return false;
      const spec = `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`;
      if (this.platform === 'win32') {
        const child = await this._openWindowsForward(run, 'L', spec, '127.0.0.1', localPort);
        if (!this._isCurrent(run)) return false;
        if (!child) continue;
        this.windowsForward = child;
        child.once('close', () => {
          if (this.windowsForward !== child) return;
          this.windowsForward = null;
          this.remotePort = null;
          if (this._isCurrent(run)) this._refreshOnce(true, run).catch(() => {});
        });
        this.localPort = localPort;
        this.remotePort = remotePort;
        this.forwardSpec = spec;
        return true;
      }
      const result = await this._run(run, this._borrowArgs([
        '-o', 'ExitOnForwardFailure=yes', '-O', 'forward', '-L', spec,
      ]), FILE_LIMIT, null, undefined, null);
      if (!this._isCurrent(run)) return false;
      if (result.code === 0) {
        this.localPort = localPort;
        this.remotePort = remotePort;
        this.forwardSpec = spec;
        return true;
      }
      if (!/Port forwarding failed|Address already in use/i.test(result.stderr)) break;
    }
    return false;
  }

  async _cancelForward(run) {
    if (!this._isCurrent(run)) return;
    const spec = this.forwardSpec;
    this.forwardSpec = null;
    this.localPort = null;
    this.remotePort = null;
    if (!spec || !this.master) return;
    if (this.platform === 'win32') {
      const child = this.windowsForward;
      this.windowsForward = null;
      if (this.processes.has(child)) await this._terminate(child);
      return;
    }
    await this._run(run, this._borrowArgs(['-O', 'cancel', '-L', spec]), FILE_LIMIT, null, undefined, null);
  }

  async _health(run) {
    const localPort = this.localPort;
    if (!localPort || !this._isCurrent(run)) return null;
    try {
      const response = await this.fetch(`http://127.0.0.1:${localPort}/healthz`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (!this._isCurrent(run) || !response.ok) return null;
      const body = await response.json();
      if (!this._isCurrent(run) || !body || typeof body !== 'object' || body.ok === false) return null;
      return {
        version: typeof body.version === 'string' ? body.version : null,
        protocol: body.protocol,
        capabilities: cleanCapabilities(body.capabilities),
        homeBridge: body.homeBridge && typeof body.homeBridge === 'object' && !Array.isArray(body.homeBridge)
          && typeof body.homeBridge.connected === 'boolean' ? body.homeBridge : null,
      };
    } catch {
      return null;
    }
  }

  _ready(run, health) {
    if (!this._isCurrent(run)) return;
    const assessment = assessBackend(health, this.requiredCapabilities);
    this.retryAttempt = 0;
    this._setFor(run, {
      state: 'ready', stage: null, reason: null, detail: null, retryAt: null,
      version: health.version, capabilities: health.capabilities,
      missing: assessment.missing,
      backendProtocol: assessment.protocol,
      protocolGap: assessment.protocolGap,
      unknownCapabilities: assessment.unknownCapabilities,
      homeBridge: health.homeBridge,
    });
    this._scheduleMonitor(run);
  }

  _backendDown(run, reason, detail) {
    if (!this._setFor(run, { state: 'backend_down', stage: null, reason, detail, retryAt: null })) return;
    this._scheduleMonitor(run);
  }

  _clearMonitor() {
    if (this.monitorTimer) this.clearTimer(this.monitorTimer);
    this.monitorTimer = null;
  }

  _scheduleMonitor(run) {
    if (!this._isCurrent(run) || !this.master) return;
    this._clearMonitor();
    let timer;
    timer = this.setTimer(() => {
      if (this.monitorTimer !== timer || !this._isCurrent(run)) return;
      this.monitorTimer = null;
      this._refreshOnce(false, run).catch(() => {}).finally(() => {
        if (!this.monitorTimer && this._isCurrent(run) && this.master) this._scheduleMonitor(run);
      });
    }, this.monitorMs);
    this.monitorTimer = timer;
    timer?.unref?.();
  }

  async _refresh(run, forceStages = false) {
    if (!this._isCurrent(run) || !this.master) return;
    const master = this.master;
    if (this.platform === 'win32' && !forceStages && this.windowsForward
        && this.processes.has(this.windowsForward) && this.now() - run.metadataAt < 60_000) {
      const health = await this._health(run);
      if (!this._isCurrent(run) || this.master !== master) return;
      if (health) {
        this._ready(run, health);
        return;
      }
    }
    const metadata = await this._metadata(run);
    if (!this._isCurrent(run) || this.master !== master) return;
    if (!metadata) {
      this.token = null;
      await this._cancelForward(run);
      this._backendDown(run, 'no_backend', '这台设备上没有正在运行的后台');
      return;
    }
    const changed = metadata.port !== this.remotePort || metadata.token !== this.token;
    if (changed) {
      if (forceStages || this.state.state !== 'ready') this._stage(run, 'forward');
      await this._cancelForward(run);
      if (!this._isCurrent(run) || this.master !== master) return;
      this.token = metadata.token;
      if (!await this._forward(run, metadata.port)) {
        if (!this._isCurrent(run) || this.master !== master) return;
        this.token = null;
        this._backendDown(run, 'forward_failed', '无法把这台设备的后台端口转到本机');
        return;
      }
    }
    if (forceStages || this.state.state !== 'ready' || changed) this._stage(run, 'check');
    const health = await this._health(run);
    if (!this._isCurrent(run) || this.master !== master) return;
    if (!health) {
      this._backendDown(run, 'backend_unhealthy', '这台设备的后台没有正常应答');
      return;
    }
    this._ready(run, health);
  }

  _refreshOnce(forceStages = false, run = this.currentRun) {
    if (!this._isCurrent(run)) return Promise.resolve();
    if (this.refreshOperation?.run === run) return this.refreshOperation.promise;
    let promise;
    promise = this._refresh(run, forceStages).finally(() => {
      if (this.refreshOperation?.promise === promise) {
        this.refreshOperation = null;
        this.refreshPromise = null;
      }
    });
    this.refreshOperation = { run, promise };
    this.refreshPromise = promise;
    return promise;
  }

  async _connect(run) {
    this._clearMonitor();
    if (!this._stage(run, 'ssh')) return;
    this.token = null;
    this.localPort = null;
    this.remotePort = null;
    this.forwardSpec = null;
    this._launchMaster(run);
    const master = await this._waitForMaster(run);
    if (!this._isCurrent(run)) return;
    if (!master.ok || !this.master) {
      const [reason, detail] = sshOfflineReason(master.stderr);
      run.intentionalMaster = true;
      const child = this.master;
      await this._terminate(child);
      if (!this._isCurrent(run)) return;
      this.currentRun = null;
      fs.rmSync(this.socketPath, { force: true });
      this._scheduleRetry(reason, detail);
      return;
    }
    const masterChild = this.master;
    this._stage(run, 'backend');
    const metadata = await this._metadata(run);
    if (!this._isCurrent(run) || this.master !== masterChild) return;
    if (!metadata) {
      this._backendDown(run, 'no_backend', '这台设备上没有正在运行的后台');
      return;
    }
    this.token = metadata.token;
    this._stage(run, 'forward');
    if (!await this._forward(run, metadata.port)) {
      if (!this._isCurrent(run) || this.master !== masterChild) return;
      this.token = null;
      this._backendDown(run, 'forward_failed', '无法把这台设备的后台端口转到本机');
      return;
    }
    this._stage(run, 'check');
    const health = await this._health(run);
    if (!this._isCurrent(run) || this.master !== masterChild) return;
    if (!health) {
      this._backendDown(run, 'backend_unhealthy', '这台设备的后台没有正常应答');
      return;
    }
    this._ready(run, health);
  }

  start() {
    if (this.stopPromise) return this.stopPromise;
    if (this.stopped) return Promise.resolve();
    const run = this.currentRun;
    if (run && this.startOperation?.run === run) return this.startOperation.promise;
    if (run && this.master) {
      if (this.state.state === 'ready') return Promise.resolve();
      return this._refreshOnce(true, run);
    }
    const oldMasters = [...this.processes]
      .filter(([, owner]) => owner.master)
      .map(([child]) => child);
    if (oldMasters.length) {
      return Promise.all(oldMasters.map(child => this._terminate(child))).then(() => this.start());
    }
    if (this.retryTimer) this.clearTimer(this.retryTimer);
    this.retryTimer = null;
    const nextRun = {
      masterClosed: false, masterReady: false, masterStderr: '', intentionalMaster: false,
    };
    this.currentRun = nextRun;
    let promise;
    promise = this._connect(nextRun).finally(() => {
      if (this.startOperation?.promise === promise) {
        this.startOperation = null;
        this.startPromise = null;
      }
    });
    this.startOperation = { run: nextRun, promise };
    this.startPromise = promise;
    return promise;
  }

  retry() {
    if (this.stopPromise) return this.stopPromise;
    if (this.stopped) return Promise.resolve();
    const run = this.currentRun;
    if (run && this.startOperation?.run === run) return this.startOperation.promise;
    if (this.retryTimer) this.clearTimer(this.retryTimer);
    this.retryTimer = null;
    if (run && this.master) return this._refreshOnce(true, run);
    return this.start();
  }

  stop() {
    if (this.stopPromise) return this.stopPromise;
    let promise;
    promise = this._stop().finally(() => {
      if (this.stopPromise === promise) this.stopPromise = null;
    });
    this.stopPromise = promise;
    return promise;
  }

  async _stop() {
    this.stopped = true;
    const run = this.currentRun;
    this.currentRun = null;
    if (run) run.intentionalMaster = true;
    if (this.retryTimer) this.clearTimer(this.retryTimer);
    this.retryTimer = null;
    this._clearMonitor();
    const processes = [...this.processes.keys()];
    this.master = null;
    await Promise.all(processes.map(child => this._terminate(child)));
    fs.rmSync(this.socketPath, { force: true });
    this.token = null;
    this.localPort = null;
    this.remotePort = null;
    this.forwardSpec = null;
  }
}

module.exports = SshConnection;
