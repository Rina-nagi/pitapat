'use strict';

const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { expandTilde } = require('../config');
const HomeFilesWorkspace = require('./home-files-workspace');
const { BATCH_LIMIT } = require('./mouse-files');
const { TEXT_RESPONSE_LIMIT } = require('./HomeConnection');

function failure(code, message, statusCode = 502) {
  return Object.assign(new Error(message), { code, statusCode });
}

class HomeFilesSync {
  constructor({ workspaces, bodies, files, getBridge }) {
    this.workspaces = workspaces;
    this.bodies = bodies;
    this.files = files;
    this.getBridge = getBridge;
    this.stores = new Map();
    this.pending = new Map();
    this.tails = new Map();
    this.eligibility = new Map();
    this.outages = new Set();
    this.errors = new Map();
  }

  target(id) {
    const workspace = this.workspaces().find(value => value.id === id);
    if (!workspace) return null;
    const bridge = this.getBridge();
    const mouse = bridge ? (bridge.config.kind === 'mousecrew' ? workspace.homeIdentity?.id : null) : this.bodies.localOriginMouse(id);
    if (!mouse) return null;
    const root = path.resolve(expandTilde(workspace.workDir));
    const key = JSON.stringify([mouse, root, bridge ? bridge.config.privateUrl || bridge.config.publicUrl : null]);
    return { id, workspace, root, bridge, mouse, key, connected: bridge ? bridge.connected : true };
  }

  store(target) {
    const previous = this.stores.get(target.id);
    if (previous?.key === target.key) return previous.store;
    const store = new HomeFilesWorkspace(target.root, this.files, target.mouse);
    this.stores.set(target.id, { key: target.key, store });
    return store;
  }

  register(runtime, resume, failStart) {
    const window = { runtime, resume, failStart, ready: false, waiting: false, serial: 0, previous: runtime.state };
    runtime.on('state', event => {
      if (event.state === 'stopped') {
        window.waiting = false; window.ready = false; window.serial++;
        this.pending.get(runtime.cfg.workspace)?.windows.delete(window);
        this.pending.get(runtime.cfg.workspace)?.followup?.delete(window);
      }
      if (window.previous === 'busy' && event.state === 'idle') this.changed(runtime.cfg.workspace, window);
      window.previous = event.state;
    });
    return { blocked: () => this.blocked(window) };
  }

  blocked(window) {
    if (window.ready) { window.ready = false; return false; }
    if (!this.target(window.runtime.cfg.workspace)) return false;
    if (!window.waiting) {
      window.waiting = true;
      const serial = ++window.serial;
      this.sync(window.runtime.cfg.workspace, window).then(() => {
        if (!window.waiting || window.serial !== serial) return;
        window.waiting = false;
        window.ready = true;
        try { window.resume(); }
        catch (error) { window.failStart(error); }
        finally { window.ready = false; }
      });
    }
    return true;
  }

  queue(target, action) {
    const controller = new AbortController();
    const deadline = Date.now() + 3000;
    const check = () => {
      if (controller.signal.aborted || Date.now() >= deadline) throw failure('timeout', '家里的说明书同步超时。');
      if (this.target(target.id)?.key !== target.key) throw failure('source_changed', '工作区的家或鼠已改变，本机文件没有改。', 409);
    };
    const context = { signal: controller.signal, check, remaining: () => Math.max(1, deadline - Date.now()) };
    const execute = () => { check(); return action(this.client(target, context)); };
    const previous = this.tails.get(target.id) || Promise.resolve();
    const worker = previous.then(execute, execute);
    this.tails.set(target.id, worker);
    const clear = () => { if (this.tails.get(target.id) === worker) this.tails.delete(target.id); };
    worker.then(clear, clear);
    let timer;
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(failure('timeout', '家里的说明书同步超时。')); }, 3000);
      timer.unref?.();
    });
    return Promise.race([worker, timeout]).finally(() => { clearTimeout(timer); controller.abort(); });
  }

  readClient(target, context) {
    return { mouse: target.mouse, check: context.check,
      list: () => this.request(target, 'list', null, context),
      read: (paths, heads) => this.read(target, paths, heads, context) };
  }

  client(target, context) {
    return { ...this.readClient(target, context), write: changes => this.write(target, changes, context) };
  }

  async request(target, action, value, context) {
    context.check();
    const endpoint = `/api/mouse-files/${encodeURIComponent(target.mouse)}${action === 'list' ? '' : `/${action}`}`;
    const result = target.bridge ? await target.bridge.requestData(action === 'list' ? 'GET' : 'POST', endpoint,
      action === 'read' ? { paths: value } : action === 'write' ? { changes: value } : undefined, undefined,
      { signal: context.signal, timeoutMs: context.remaining() }) : await (action === 'list' ? this.files.list(target.mouse)
      : action === 'read' ? this.files.read(target.mouse, value) : this.files.write(target.mouse, value, null));
    context.check();
    return result;
  }

  readGroups(paths, heads, remote) {
    const groups = [];
    let group = [], bytes = 0, characters = JSON.stringify({ files: [] }).length;
    for (const file of paths) {
      const size = heads.get(file).bytes;
      const length = JSON.stringify({ path: file, content: '' }).length + 4 * Math.ceil(size / 3);
      if (group.length && (bytes + size > BATCH_LIMIT || (remote && characters + length + 1 > TEXT_RESPONSE_LIMIT))) {
        groups.push(group); group = []; bytes = 0; characters = JSON.stringify({ files: [] }).length;
      }
      group.push(file); bytes += size; characters += length + (group.length > 1 ? 1 : 0);
    }
    if (group.length) groups.push(group);
    return groups;
  }

  async read(target, paths, heads, context) {
    const contents = new Map();
    for (const group of this.readGroups(paths, heads, Boolean(target.bridge))) {
      const result = await this.request(target, 'read', group, context);
      if (!result || !Array.isArray(result.files) || result.files.length !== group.length
        || result.files.some((entry, index) => entry.path !== group[index])) throw failure('invalid_home_files', '家里的文件回包不完整。');
      for (const entry of result.files) contents.set(entry.path, entry.content);
    }
    return contents;
  }

  async write(target, changes, context) {
    const results = new Map();
    let batch = [], bytes = 0;
    const flush = async () => {
      if (!batch.length) return;
      const reply = await this.request(target, 'write', batch, context);
      if (!reply || !Array.isArray(reply.results) || reply.results.length !== batch.length
        || reply.results.some((entry, index) => entry.path !== batch[index].path)) throw failure('invalid_home_files', '家里的写入回执不完整。');
      for (const entry of reply.results) results.set(entry.path, entry);
    };
    for (const change of changes) {
      const size = this.files.decode(change.path, change.content)?.length || 0;
      if (batch.length && bytes + size > BATCH_LIMIT) { await flush(); batch = []; bytes = 0; }
      batch.push(change); bytes += size;
    }
    await flush();
    return results;
  }

  unavailable(target, windows, error) {
    this.errors.set(target.key, error.code || 'sync_unavailable');
    if (['not_registered', 'http_403'].includes(error.code) || error.statusCode === 403
      || ((error.code === 'http_404' || error.statusCode === 404) && error.upstreamError === 'not_registered')) {
      this.eligibility.set(target.key, false);
      return { enabled: false };
    }
    if (this.eligibility.get(target.key) === false) return { enabled: false, error: error.code || 'sync_unavailable' };
    let last, hasBaseline = false;
    try {
      const store = this.store(target);
      last = store.status().lastSyncedAt;
      hasBaseline = store.hasBaseline();
    } catch (stateError) { error = stateError; }
    if (windows.size && !this.outages.has(target.key)
      && (error.code !== 'disconnected' || this.eligibility.get(target.key) === true || hasBaseline)) {
      const text = ['source_changed', 'sync_state_unavailable'].includes(error.code) ? error.message
        : `家连不上，这回用的是这台的说明书（${last ? `上次跟家里对上是 ${last}` : '还没跟家里对过'}）`;
      this.notice(windows, text);
      this.outages.add(target.key);
    }
    return { enabled: this.eligibility.get(target.key) ?? null, error: error.code || 'sync_unavailable' };
  }

  notice(windows, text) {
    for (const window of windows) window.runtime.emit('flow', { agent: window.runtime.name,
      kind: 'log', text, turn: false, showInConversation: true, ts: new Date().toISOString() });
  }

  sync(id, window) {
    const target = this.target(id);
    if (!target) return Promise.resolve({ enabled: false });
    if (!target.connected) return Promise.resolve(this.unavailable(target,
      new Set(window ? [window] : []), failure('disconnected', '家连不上。')));
    const pending = this.pending.get(id);
    if (pending) { if (window) pending.windows.add(window); return pending.promise; }
    const job = { windows: new Set(window ? [window] : []), followup: null };
    const work = this.queue(target, async client => {
      const manifest = await client.list();
      this.eligibility.set(target.key, true);
      const store = this.store(target);
      await store.sync(manifest, client);
      return store;
    });
    job.promise = work.then(store => {
      this.outages.delete(target.key);
      this.errors.delete(target.key);
      const messages = store.notifications();
      if (job.windows.size) { for (const message of messages) this.notice(job.windows, message.text); store.notified(messages); }
      return { enabled: true };
    }).catch(error => this.unavailable(target, job.windows, error)).finally(() => {
      if (this.pending.get(id) === job) this.pending.delete(id);
      if (job.followup?.size) { for (const next of job.followup) void this.sync(id, next); }
      else if (job.followup) void this.sync(id, null);
    });
    this.pending.set(id, job);
    return job.promise;
  }

  async copySync(id, signal) {
    const deadline = Date.now() + 600000;
    const beforeCopy = this.pending.get(id);
    if (beforeCopy) await beforeCopy.promise;
    for (;;) {
      signal.throwIfAborted();
      if (Date.now() >= deadline) throw failure('files_unavailable', '等待说明书同步超时，拷贝没有完成。', 409);
      const result = await this.sync(id, null);
      if (result.enabled === true && !result.error) return this.status(id);
      if (!['timeout', 'disconnected', 'network'].includes(result.error)) {
        const code = result.error || this.errors.get(this.target(id)?.key);
        throw failure('files_unavailable', `这轮说明书同步失败（${code || '不可同步'}），拷贝没有完成。`, 409);
      }
      await delay(250, undefined, { signal, ref: false });
    }
  }

  changed(id, window) {
    const pending = this.pending.get(id);
    if (!pending) { void this.sync(id, window); return; }
    pending.followup ||= new Set();
    if (window) pending.followup.add(window);
  }

  status(id) {
    const target = this.target(id);
    if (!target) return { enabled: false, connected: false, lastSyncedAt: null, conflicts: [] };
    return { enabled: this.eligibility.get(target.key) ?? null, connected: target.connected,
      error: this.errors.get(target.key) || null, ...this.store(target).status() };
  }

  prepareOverwrite(id, mouse, homeDevice) {
    const workspace = this.workspaces().find(value => value.id === id);
    const store = new HomeFilesWorkspace(path.resolve(expandTilde(workspace.workDir)), this.files, mouse);
    store.prepareOverwrite(mouse, homeDevice);
    this.stores.delete(id);
  }

  copySource(id, mouse, signal) {
    const workspace = this.workspaces().find(value => value.id === id);
    const target = { id, mouse, root: path.resolve(expandTilde(workspace.workDir)), bridge: null };
    const check = () => {
      signal.throwIfAborted();
      if (this.workspaces().find(value => value.id === id)?.workDir !== workspace.workDir) {
        throw failure('source_changed', '工作区已改变，拷贝停止。', 409);
      }
    };
    return { workspace, target, context: { signal, check } };
  }

  async copyFiles(id, mouse, signal) {
    const { target, context } = this.copySource(id, mouse, signal);
    const client = this.readClient(target, context);
    const store = new HomeFilesWorkspace(target.root, this.files, mouse);
    await store.copy(await client.list(), client);
    return store.status();
  }

  preparedFor(id, mouse, homeDevice) {
    const workspace = this.workspaces().find(value => value.id === id);
    return new HomeFilesWorkspace(path.resolve(expandTilde(workspace.workDir)), this.files, mouse).preparedFor(mouse, homeDevice);
  }

  async registered(id, signal) {
    signal.throwIfAborted();
    const target = this.target(id);
    if (!target) return false;
    if (!target.connected) throw failure('disconnected', '家连不上，不能判断目标是否已登记。');
    try { await this.queue(target, client => client.list()); signal.throwIfAborted(); return true; }
    catch (error) {
      if (error.code === 'not_registered' || error.statusCode === 403
        || (error.statusCode === 404 && error.upstreamError === 'not_registered')) return false;
      throw error;
    }
  }

  async publishCopy(id, mouse, signal) {
    const { workspace, target, context } = this.copySource(id, mouse, signal);
    return new HomeFilesWorkspace(target.root, this.files, workspace.homeIdentity?.id || mouse).publish(this.client(target, context));
  }

  conflict(id, file) {
    const target = this.target(id);
    if (!target || !target.connected) throw failure('disconnected', '家连不上，暂时看不了另一份。');
    return this.queue(target, client => this.store(target).inspect(file, client));
  }

  resolve(id, file, keep) {
    const target = this.target(id);
    if (!target || !target.connected) throw failure('disconnected', '家连不上，这份冲突还没有处理。');
    return this.queue(target, client => this.store(target).resolve(file, keep, client));
  }
}

module.exports = HomeFilesSync;
