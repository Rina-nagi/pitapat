const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./atomic-file');
const DeviceCommands = require('./device-commands');

class HomeCommands {
  constructor({ directory, kind, handlers, get, post, current, say }) {
    this.file = path.join(directory, 'home-commands.json');
    this.kind = kind;
    this.handlers = handlers;
    this.get = get;
    this.post = post;
    this.current = current;
    this.say = say;
    this.records = [];
    this.warnings = new WeakMap();
    this.pulling = null;
    this.active = null;
    this.controller = null;
    this.again = false;
    this.stopped = false;
    this.unavailable = false;
    this._load();
  }

  _load() {
    let loaded = false;
    try {
      const records = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      loaded = true;
      if (!Array.isArray(records) || !records.every(row => this._validRow(row))
          || new Set(records.map(row => row.id)).size !== records.length) throw new Error();
      this.records = records;
      if (records.some(row => row.state === 'running')) {
        this._write(records.map(row => row.state === 'running'
          ? { ...row, state: 'ready', reply: { status: 'interrupted' } } : row));
      }
    } catch (error) {
      if (loaded || error.code !== 'ENOENT') {
        this.unavailable = true;
        this.say('warn', 'home_commands_ledger_unavailable');
      }
    }
  }

  poll(controller) {
    if (this.kind !== 'mousecrew' || this.stopped || !this.current(controller)) return;
    this.controller = controller;
    if (this.pulling) { this.again = true; return this.pulling; }
    this.pulling = this._poll(controller).catch(() => {
      if (!this.stopped) this._warn(controller, 'command_state_write_failed', this.active);
    }).finally(() => {
      this.pulling = null;
      if (!this.again || this.stopped) return;
      this.again = false;
      void this.poll(this.controller);
    });
    return this.pulling;
  }

  async _poll(controller) {
    if (this.unavailable) return this._warn(controller, 'home_commands_ledger_unavailable');
    let command;
    if (!this.active) {
      try {
        const payload = await this.get(controller, '/api/device-commands/next');
        if (payload?.command !== null) {
          try { command = DeviceCommands.pulled(payload?.command); }
          catch { this._warn(controller, 'invalid_command_response'); }
        }
      } catch (error) {
        if (this.current(controller)) this._warn(controller, this._requestCode('pull', error));
      }
    }
    if (!this.current(controller) || this.stopped) return;
    if (command) {
      const known = this.records.find(row => row.id === command.id);
      if (known?.state === 'ready') await this._send(controller, known);
      else if (!known && !this.active) {
        this._write([...this.records, { id: command.id, name: command.name, state: 'running' }]);
        this.active = command;
        void this._run(command);
      }
    }
    for (const row of this.records.filter(item => item.state === 'ready' && item.id !== command?.id)) {
      if (!this.current(controller)) return;
      await this._send(controller, row);
    }
  }

  async _run(command) {
    let finished;
    try {
      const execution = await this._execute(command);
      finished = execution.finished;
      if (this.stopped) return;
      this._write(this.records.map(row => row.id === command.id ? { ...row, state: 'ready', reply: execution.reply } : row));
      void this.poll(this.controller);
    } catch {
      if (!this.stopped) this._warn(this.controller, 'command_state_write_failed', command);
    } finally {
      await finished;
      this.active = null;
      if (!this.stopped) void this.poll(this.controller);
    }
  }

  async _execute(command) {
    if (!Object.hasOwn(this.handlers, command.name) || typeof this.handlers[command.name] !== 'function') {
      return { reply: { status: 'unsupported' }, finished: Promise.resolve() };
    }
    this.executionAbort = new AbortController();
    const signal = this.executionAbort.signal;
    const deadline = new Promise(resolve => {
      this.stopExecution = () => resolve({ status: 'interrupted' });
      this.executionTimer = setTimeout(() => {
        resolve({ status: 'failed', reason: 'timeout' });
        this.executionAbort.abort();
      }, command.timeoutMs);
    });
    const work = Promise.resolve().then(() => this.handlers[command.name](command.params, { signal }))
      .then(result => DeviceCommands.reply({ status: 'done', ...(result === undefined ? {} : { result }) }))
      .catch(error => ({ status: 'failed', reason: Array.from(String(error?.code || error?.message || 'command_failed'))
        .slice(0, DeviceCommands.REASON_LIMIT).join('') }));
    try { return { reply: await Promise.race([deadline, work]), finished: work }; }
    finally {
      clearTimeout(this.executionTimer);
      this.stopExecution = null;
      this.executionAbort = null;
    }
  }

  async _send(controller, row) {
    try { await this.post(`/api/device-commands/${encodeURIComponent(row.id)}/result`, row.reply); }
    catch (error) {
      if (error.statusCode !== 409 && error.statusCode !== 404) {
        if (this.current(controller)) this._warn(controller, this._requestCode('result', error), row);
        return false;
      }
      this._warn(controller, `result_http_${error.statusCode}`, row);
    }
    if (this.stopped) return false;
    this._settled(row.id);
    this.again = true;
    return true;
  }

  _settled(id) {
    const records = this.records.map(row => row.id === id ? { ...row, state: 'settled', settledAt: Date.now() } : row);
    const settled = records.filter(row => row.state === 'settled').sort((a, b) => a.settledAt - b.settledAt);
    const removed = new Set(settled.slice(0, Math.max(0, settled.length - 2000)).map(row => row.id));
    this._write(records.filter(row => !removed.has(row.id)));
  }

  _requestCode(prefix, error) {
    const code = /^(?:http_\d{3}|network|timeout|unauthorized|token_unreadable|disconnected|aborted|invalid_json|response_too_large|unsupported_endpoint)$/.test(error?.code)
      ? error.code : 'request_failed';
    return `${prefix}_${code}`;
  }

  _warn(controller, code, command) {
    if (!controller || this.stopped) return;
    if (!this.warnings.has(controller)) this.warnings.set(controller, new Set());
    const seen = this.warnings.get(controller);
    const key = command ? `${command.id}:${code}` : code;
    if (seen.has(key)) return;
    seen.add(key);
    this.say('warn', `device-command ${code}${command ? ` id=${command.id} name=${command.name}` : ''}`);
  }

  _write(records) {
    atomicWrite(fs, this.file, JSON.stringify(records));
    this.records = records;
  }

  _validRow(row) {
    if (!row || !DeviceCommands.validId(row.id) || !DeviceCommands.validName(row.name)
        || !['running', 'ready', 'settled'].includes(row.state)) return false;
    if (row.state === 'running') return !Object.hasOwn(row, 'reply');
    try { DeviceCommands.reply(row.reply); }
    catch { return false; }
    return row.state !== 'settled' || Number.isFinite(row.settledAt);
  }

  destroy() {
    this.stopped = true;
    clearTimeout(this.executionTimer);
    this.executionAbort?.abort();
    this.stopExecution?.();
  }
}

module.exports = HomeCommands;
