const RemoteInstallRun = require('./RemoteInstallRun');
const remoteInstallProbe = require('./remoteInstallProbe');
const remoteInstallState = require('./remoteInstallState');
const SshInstallSession = require('./SshInstallSession');
const ServerBundleCache = require('./ServerBundleCache');

function sameResult(left, right) {
  return left?.ok === right?.ok && left?.step === right?.step && left?.text === right?.text;
}

class RemoteBackendInstaller {
  constructor({ userData, resourcesPath, net, cache = new ServerBundleCache({ userData, resourcesPath,
    fetch: (...args) => net.fetch(...args) }), appVersion, onProgress, now = Date.now }) {
    Object.assign(this, { cache, appVersion, onProgress, now });
    this.entries = new Map();
    this.tasks = new Map();
    this.closed = false;
  }

  state(id, state) {
    const entry = this.entries.get(id);
    const task = this.tasks.get(id);
    return remoteInstallState(entry?.transport?.isCurrent() ? entry.data : null, this.appVersion, state, {
      progress: task?.step ? { step: task.step } : null,
      result: entry?.result ?? null,
    });
  }

  _change(entry, update) {
    const { id } = entry.connection;
    const status = entry.connection.device().state;
    const previous = this.state(id, status);
    update();
    const next = this.state(id, status);
    if (previous.kind !== next.kind || previous.offer !== next.offer || previous.progress?.step !== next.progress?.step
        || !sameResult(previous.result, next.result)) entry.notify();
  }

  observe(connection, notify) {
    if (this.closed) return;
    const { id } = connection;
    let entry = this.entries.get(id);
    if (entry?.transport?.isCurrent()) return;
    const task = this.tasks.get(id);
    if (task && task.step !== 'fetch') task.controller.abort(new Error('SSH 连接断开了。'));
    entry?.probe?.controller.abort();
    const status = connection.device().state;
    if (!['backend_down', 'ready'].includes(status)) return;
    entry = { connection, notify, result: entry?.result ?? null, data: null, transport: connection.installationTransport() };
    this.entries.set(id, entry);
    void this._probe(entry);
  }

  _probe(entry) {
    const controller = new AbortController();
    const signal = controller.signal;
    const session = new SshInstallSession(entry.transport, signal);
    const promise = remoteInstallProbe(session).catch(() => ({ kind: 'unknown' })).then(data => {
      if (!signal.aborted && entry.transport.isCurrent()) this._change(entry, () => { entry.data = data; });
    }).finally(() => { if (entry.probe?.promise === promise) entry.probe = null; });
    entry.probe = { controller, promise };
    return promise;
  }

  request(connection, action) {
    const { id } = connection;
    if (this.tasks.has(id)) return Promise.resolve({ ok: false, reason: '这台设备正在装后台。' });
    const entry = this.entries.get(id);
    const state = this.state(id, connection.device().state);
    if (this.closed || !entry || entry.connection !== connection || state.offer !== action) {
      return Promise.resolve({ ok: false, reason: state.reason || '现在不能对这台设备执行此操作。' });
    }
    const task = { controller: new AbortController(), step: 'inspect', lastByteAt: -Infinity };
    this._change(entry, () => { this.tasks.set(id, task); entry.result = null; });
    task.promise = this._run(entry, task, action);
    return task.promise;
  }

  _setStep(entry, task, step) {
    if (task.step === step) return;
    this._change(entry, () => { task.step = step; });
  }

  _bytes(id, task, step, bytes, total) {
    if (task.step !== step || task.controller.signal.aborted) return;
    const now = this.now();
    if (now - task.lastByteAt < 250) return;
    task.lastByteAt = now;
    this.onProgress({ deviceId: id, step, bytes, total });
  }

  async _run(entry, task, action) {
    const { connection, transport } = entry;
    const { id } = connection;
    const run = new RemoteInstallRun({
      connection, transport, action, cache: this.cache, appVersion: this.appVersion, controller: task.controller,
      step: step => this._setStep(entry, task, step),
      readBack: data => this._change(entry, () => { entry.data = data; }),
      bytes: (step, bytes, total) => this._bytes(id, task, step, bytes, total),
    });
    let result;
    try {
      result = await run.run();
    } catch (error) {
      const name = { inspect: '查看设备', fetch: '取包', send: '送包', unpack: '解包', start: '安装', verify: '核对',
        rollback: '换回', cleanup: '清理' }[task.step];
      result = { ok: false, step: task.step, text: `${name}没有完成：${error.message || '连接或安装已中断。'}` };
    }
    try {
      if (!task.controller.signal.aborted && transport.isCurrent()) await this._probe(entry);
    } finally {
      this._change(entry, () => {
        const live = this.entries.get(id);
        if (live) live.result = result;
        this.tasks.delete(id);
      });
    }
    return { ok: result.ok, reason: result.ok ? null : result.text };
  }

  async cancel(id) {
    const task = this.tasks.get(id);
    const entry = this.entries.get(id);
    task?.controller.abort(new Error('设备已停用、移除，或 App 正在退出。'));
    entry?.probe?.controller.abort();
    if (entry) entry.data = null;
    await Promise.allSettled([task?.promise, entry?.probe?.promise]);
  }

  async close() {
    this.closed = true;
    await Promise.all([...this.entries.keys()].map(id => this.cancel(id)));
    this.entries.clear();
  }
}

module.exports = RemoteBackendInstaller;
