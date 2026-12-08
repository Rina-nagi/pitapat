const fs = require('node:fs');
const path = require('node:path');
const runCommand = require('./run-command');
const { createSay } = require('./logbook');
const WindowsScheduledTasks = require('./WindowsScheduledTasks');

const REGISTRY_FILE = 'resident-services.json';
const CHILD_ENV_KEYS = ['PATH', 'LANG', 'LC_ALL', 'HOME', 'TMPDIR'];
const WINDOWS_CHILD_ENV_KEYS = ['SystemRoot', 'ComSpec', 'PATHEXT'];
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function childEnv(env, platform) {
  const keys = platform === 'win32' ? [...CHILD_ENV_KEYS, ...WINDOWS_CHILD_ENV_KEYS] : CHILD_ENV_KEYS;
  return Object.fromEntries(keys
    .filter(key => typeof env[key] === 'string' && env[key])
    .map(key => [key, env[key]]));
}

async function defaultRun(command, args, options) {
  try {
    const { stdout, stderr } = await runCommand(command, args, {
      env: options.env, timeout: options.timeout, maxBuffer: 1024 * 1024,
    });
    return { status: 0, stdout, stderr, error: null, timedOut: false };
  } catch (error) {
    return { status: error.exitCode ?? null, stdout: error.stdout || '', stderr: error.stderr || '',
      error, timedOut: Boolean(error.killed) };
  }
}

function failure(message, statusCode, code) {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (code) error.code = code;
  return error;
}

function fieldError(index, field, detail) {
  throw new Error(`services[${index}].${field} ${detail}`);
}

function validateRegistry(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('登记表必须是对象');
  }
  if (!Array.isArray(value.services)) throw new Error('services 必须是数组');
  const ids = new Set();
  const services = value.services.map((service, index) => {
    if (!service || typeof service !== 'object' || Array.isArray(service)) {
      fieldError(index, '', '必须是对象');
    }
    if (typeof service.id !== 'string' || !/^[a-z0-9-]+$/.test(service.id)) {
      fieldError(index, 'id', '必须只含小写字母、数字或连字符');
    }
    if (ids.has(service.id)) fieldError(index, 'id', '不能重复');
    ids.add(service.id);
    if (typeof service.name !== 'string' || !service.name.trim()) {
      fieldError(index, 'name', '必须是非空字符串');
    }
    const launchdLabel = optionalText(index, service, 'launchdLabel');
    const scheduledTask = optionalText(index, service, 'scheduledTask');
    if (!launchdLabel && !scheduledTask) {
      throw new Error(`services[${index}] 缺 launchdLabel 和 scheduledTask 两项：至少写一个，写这台设备上它登记成的名字`);
    }
    let health = null;
    if (service.health !== undefined) {
      if (!service.health || typeof service.health !== 'object' || Array.isArray(service.health)) {
        fieldError(index, 'health', '必须是对象');
      }
      if (typeof service.health.url !== 'string') {
        fieldError(index, 'health.url', '必须是字符串');
      }
      let url;
      try { url = new URL(service.health.url); } catch { fieldError(index, 'health.url', '必须是 URL'); }
      if (!['http:', 'https:'].includes(url.protocol) || !LOCAL_HOSTS.has(url.hostname)) {
        fieldError(index, 'health.url', '只允许本机 HTTP 地址');
      }
      if (typeof service.health.bearerKeyFile !== 'string'
          || !path.isAbsolute(service.health.bearerKeyFile)) {
        fieldError(index, 'health.bearerKeyFile', '必须是绝对路径');
      }
      health = { url: url.href, bearerKeyFile: service.health.bearerKeyFile };
    }
    const logs = service.logs === undefined ? [] : service.logs;
    if (!Array.isArray(logs)) fieldError(index, 'logs', '必须是数组');
    if (logs.length > 4) fieldError(index, 'logs', '最多 4 个');
    if (logs.some(file => typeof file !== 'string' || !path.isAbsolute(file))) {
      fieldError(index, 'logs', '每一项都必须是绝对路径');
    }
    return {
      id: service.id, name: service.name, launchdLabel, scheduledTask,
      health, logs: [...logs],
    };
  });
  return services;
}

function optionalText(index, service, field) {
  if (service[field] === undefined) return null;
  if (typeof service[field] !== 'string' || !service[field].trim()) {
    fieldError(index, field, '必须是非空字符串');
  }
  return service[field];
}

function indentWidth(line) {
  const whitespace = /^\s*/.exec(line)[0];
  return [...whitespace].reduce((width, char) => width + (char === '\t' ? 8 : 1), 0);
}

function parseLaunchctl(text) {
  const fields = String(text).split('\n').flatMap(line => {
    const match = /^\s*(state|runs|pid|last exit code)\s*=\s*(.*?)\s*$/.exec(line);
    return match ? [{ indent: indentWidth(line), key: match[1], value: match[2] }] : [];
  });
  if (!fields.length) return {};
  const topIndent = Math.min(...fields.map(field => field.indent));
  return Object.fromEntries(fields
    .filter(field => field.indent === topIndent)
    .map(field => [field.key, field.value]));
}

function integer(value) {
  const parsed = Number.parseInt(value || '', 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function launchdResult(state, values = {}) {
  return {
    state,
    pid: values.pid ?? null,
    runs: values.runs ?? null,
    lastExitCode: values.lastExitCode ?? null,
    raw: values.raw ?? null,
  };
}

function tailFile(file, limit) {
  let fd;
  try { fd = fs.openSync(file, 'r'); }
  catch (error) {
    if (error.code === 'ENOENT') return { path: file, exists: false, lines: [], truncated: false };
    throw error;
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (size === 0) return { path: file, exists: true, lines: [], truncated: false };
    let end = size;
    const last = Buffer.alloc(1);
    if (fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] === 0x0a) end -= 1;
    if (end === 0) return { path: file, exists: true, lines: [], truncated: false };
    const chunks = [];
    let position = end;
    let newlines = 0;
    while (position > 0 && newlines < limit) {
      const length = Math.min(64 * 1024, position);
      const buffer = Buffer.allocUnsafe(length);
      position -= length;
      const bytes = fs.readSync(fd, buffer, 0, length, position);
      const chunk = buffer.subarray(0, bytes);
      for (const byte of chunk) if (byte === 0x0a) newlines += 1;
      chunks.unshift(chunk);
    }
    let bytes = Buffer.concat(chunks);
    let start = 0;
    if (newlines >= limit) {
      let remaining = limit;
      for (let index = bytes.length - 1; index >= 0; index -= 1) {
        if (bytes[index] !== 0x0a) continue;
        remaining -= 1;
        if (remaining === 0) { start = index + 1; break; }
      }
    }
    const truncated = position + start > 0;
    bytes = bytes.subarray(start);
    const lines = bytes.toString('utf8').split('\n').map(line => line.replace(/\r$/, ''));
    return { path: file, exists: true, lines, truncated };
  } finally {
    fs.closeSync(fd);
  }
}

class ResidentServices {
  constructor({ directory, logbook = null, env = process.env, uid = process.getuid?.(),
    platform = process.platform,
    run = defaultRun, fetchImpl = global.fetch, launchctlTimeoutMs = 5000,
    healthTimeoutMs = 3000, restartCommandTimeoutMs = 20000,
    restartWaitMs = 5000, restartPollMs = 100 } = {}) {
    if (typeof directory !== 'string' || !directory) throw new TypeError('directory is required');
    this.registryFile = path.join(directory, REGISTRY_FILE);
    this.env = childEnv(env, platform);
    this.uid = uid;
    this.platform = platform;
    this.run = run;
    this.fetch = fetchImpl;
    this.launchctlTimeoutMs = launchctlTimeoutMs;
    this.healthTimeoutMs = healthTimeoutMs;
    this.restartCommandTimeoutMs = restartCommandTimeoutMs;
    this.restartWaitMs = restartWaitMs;
    this.restartPollMs = restartPollMs;
    this.windows = platform === 'win32' ? new WindowsScheduledTasks({
      run, env: this.env, timeoutMs: launchctlTimeoutMs, commandTimeoutMs: restartCommandTimeoutMs,
      within: (promise, timeoutMs, timeoutValue) => this._within(promise, timeoutMs, timeoutValue),
    }) : null;
    this.say = createSay({ logbook, kind: 'resident-services' });
  }

  readRegistry() {
    let value;
    try { value = JSON.parse(fs.readFileSync(this.registryFile, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') return { ok: true, services: [] };
      return { ok: false, error: error instanceof SyntaxError ? '登记表不是合法 JSON' : '登记表读不到' };
    }
    try { return { ok: true, services: validateRegistry(value) }; }
    catch (error) { return { ok: false, error: error.message }; }
  }

  async _within(promise, timeoutMs, timeoutValue) {
    let timer;
    const guarded = Promise.resolve(promise).catch(error => ({ error }));
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(timeoutValue), timeoutMs); });
    try { return await Promise.race([guarded, timeout]); }
    finally { clearTimeout(timer); }
  }

  async _launchctl(args, timeoutMs = this.launchctlTimeoutMs) {
    return this._within(
      Promise.resolve().then(() => this.run('launchctl', args, { env: this.env, timeout: timeoutMs })),
      timeoutMs,
      { status: null, stdout: '', stderr: '', timedOut: true },
    );
  }

  async launchdStatus(service, timeoutMs = this.launchctlTimeoutMs) {
    if (!Number.isInteger(this.uid)) return launchdResult('unsupported');
    const result = await this._launchctl(['print', `gui/${this.uid}/${service.launchdLabel}`], timeoutMs);
    if (result.timedOut) return launchdResult('unknown');
    if (result.error?.code === 'ENOENT') return launchdResult('unsupported');
    const combined = `${result.stdout || ''}\n${result.stderr || ''}`;
    if (result.status === 113 || /Could not find service/i.test(combined)) {
      return launchdResult('not_loaded');
    }
    if (result.error || result.status !== 0) return launchdResult('unknown');
    const fields = parseLaunchctl(result.stdout);
    const values = {
      pid: integer(fields.pid), runs: integer(fields.runs),
      lastExitCode: integer(fields['last exit code']), raw: fields.state || null,
    };
    if (values.raw === 'running' && values.pid !== null) return launchdResult('running', values);
    if (values.raw === 'spawn scheduled' && values.pid === null) return launchdResult('not_running', values);
    return launchdResult('unknown', values);
  }

  async health(service) {
    if (!service.health) return { state: 'none', status: null, ms: 0 };
    const started = Date.now();
    let key;
    try { key = fs.readFileSync(service.health.bearerKeyFile, 'utf8').split(/\r?\n/, 1)[0].trimEnd(); }
    catch { return { state: 'key_unreadable', status: null, ms: Date.now() - started }; }
    if (!key) return { state: 'key_unreadable', status: null, ms: Date.now() - started };
    const controller = new AbortController();
    const request = Promise.resolve().then(() => this.fetch(service.health.url, {
      headers: { Authorization: `Bearer ${key}` }, redirect: 'manual', signal: controller.signal,
    }));
    const result = await this._within(request, this.healthTimeoutMs, { timedOut: true });
    if (result.timedOut) {
      controller.abort();
      return { state: 'timeout', status: null, ms: Date.now() - started };
    }
    if (result.error) {
      controller.abort();
      return { state: 'refused', status: null, ms: Date.now() - started };
    }
    controller.abort();
    if (typeof result.body?.cancel === 'function') {
      try { await result.body.cancel(); } catch {}
    }
    return {
      state: result.status === 200 ? 'ok' : 'http_error',
      status: result.status,
      ms: Date.now() - started,
    };
  }

  // 这块常驻在每台系统上认的东西不一样：Mac 认 launchd（现有的认法不搬家），
  // Windows 认当前用户的计划任务（新文件里），别的系统这一版不看也不重启。
  async serviceStatus(service) {
    if (this.windows) {
      if (!service.scheduledTask) return { scheduledTask: this.windows.emptyStatus() };
      return { scheduledTask: await this.windows.status(service.scheduledTask) };
    }
    if (this.platform !== 'darwin') return { launchd: launchdResult('unsupported') };
    if (!service.launchdLabel) return { launchd: launchdResult('other_platform') };
    return { launchd: await this.launchdStatus(service) };
  }

  async list() {
    const checkedAt = new Date().toISOString();
    const registry = this.readRegistry();
    if (!registry.ok) return { checkedAt, platform: this.platform, registry: { ok: false, error: registry.error }, services: [] };
    const services = await Promise.all(registry.services.map(async service => {
      const [status, health] = await Promise.all([
        this.serviceStatus(service), this.health(service),
      ]);
      return { id: service.id, name: service.name, ...status, health, logs: service.logs.length };
    }));
    return { checkedAt, platform: this.platform, registry: { ok: true }, services };
  }

  _service(id) {
    const registry = this.readRegistry();
    if (!registry.ok) throw failure(registry.error, 500, 'registry_invalid');
    const service = registry.services.find(candidate => candidate.id === id);
    if (!service) throw failure('service not found', 404, 'not_found');
    return service;
  }

  logs(id, limit) {
    const service = this._service(id);
    return { id, files: service.logs.map(file => tailFile(file, limit)) };
  }

  async restart(id) {
    const service = this._service(id);
    if (this.windows) return this._restartWindows(service);
    if (this.platform !== 'darwin') {
      this.say('error', `restart ${id} result=unsupported`);
      throw failure('unsupported', 409, 'unsupported');
    }
    if (!service.launchdLabel) {
      this.say('error', `restart ${id} result=other_platform`);
      throw failure('other_platform', 409, 'other_platform');
    }
    let before = { pid: null, runs: null };
    let after = { pid: null, runs: null };
    try {
      const beforeState = await this.launchdStatus(service);
      before = { pid: beforeState.pid, runs: beforeState.runs };
      if (['not_loaded', 'unsupported'].includes(beforeState.state)) {
        throw failure(beforeState.state, 409, beforeState.state);
      }
      const result = await this._launchctl(
        ['kickstart', '-k', `gui/${this.uid}/${service.launchdLabel}`],
        this.restartCommandTimeoutMs,
      );
      if (result.error?.code === 'ENOENT') throw failure('unsupported', 409, 'unsupported');
      const combined = `${result.stdout || ''}\n${result.stderr || ''}`;
      if (result.status === 113 || /Could not find service/i.test(combined)) {
        throw failure('not_loaded', 409, 'not_loaded');
      }
      if (result.timedOut || result.error || result.status !== 0) {
        throw failure('restart failed', 502, 'restart_failed');
      }
      const deadline = Date.now() + this.restartWaitMs;
      let afterState = await this.launchdStatus(service, Math.max(1, deadline - Date.now()));
      const hasBaseline = beforeState.state === 'running' || beforeState.state === 'not_running';
      const changed = () => hasBaseline && (
        (afterState.pid !== null && afterState.pid !== beforeState.pid)
        || (afterState.runs !== null && beforeState.runs !== null && afterState.runs > beforeState.runs)
      );
      while (!changed() && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, Math.min(this.restartPollMs, deadline - Date.now())));
        afterState = await this.launchdStatus(service, Math.max(1, deadline - Date.now()));
      }
      after = { pid: afterState.pid, runs: afterState.runs };
      const confirmed = changed();
      this.say('info', `restart ${id} confirmed=${confirmed} pid=${before.pid ?? '-'}->${after.pid ?? '-'} runs=${before.runs ?? '-'}->${after.runs ?? '-'}`);
      return { ok: true, before, after, confirmed };
    } catch (error) {
      this.say('error', `restart ${id} result=${error.code || 'failed'} pid=${before.pid ?? '-'}->${after.pid ?? '-'} runs=${before.runs ?? '-'}->${after.runs ?? '-'}`);
      throw error;
    }
  }

  async _restartWindows(service) {
    if (!service.scheduledTask) throw failure('other_platform', 409, 'other_platform');
    try {
      return await this.windows.restart(service.scheduledTask, {
        waitMs: this.restartWaitMs, pollMs: this.restartPollMs,
        onLog: (level, line) => this.say(level, `restart ${service.id} ${line}`),
      });
    } catch (error) {
      const code = error.code || 'failed';
      if (code === 'restart_failed') throw failure('restart failed', 502, code);
      if (['unknown', 'not_found', 'not_current_user', 'owner_unknown', 'disabled', 'other_platform', 'unsupported'].includes(code)) {
        throw failure(code, 409, code);
      }
      throw error;
    }
  }
}

module.exports = ResidentServices;
