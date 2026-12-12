'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { mergeWindowEnvironment } = require('./window-env');
const { productsForWindow } = require('./handoff-products');
const timers = require('./handoff-prewrite-timers');
const HandoffPrewriteFailure = require('./HandoffPrewriteFailure');

const STALL_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 30 * 60 * 1000;

class HandoffPrewrite {
  constructor(cfg, deps = {}) {
    this.cfg = cfg;
    this.fs = deps.fs || fs;
    this.now = deps.now || Date.now;
    this.spawn = deps.spawn || spawn;
    this.scopedTokens = deps.scopedTokens || null;
    this.getRelayHandoffs = deps.getRelayHandoffs;
    this.kind = deps.kind || 'Pi';
    this.onReady = deps.onReady || (() => {});
    this.onFailure = deps.onFailure || (() => {});
    this.log = deps.log || (() => {});
    this.failures = new HandoffPrewriteFailure({ kind: this.kind, log: message => this.log(message),
      onFailure: failure => this.onFailure(failure), retain: record => this.retainFailureRecord(record),
      diagnostic: (record, error, phase) => this.failureDiagnostic(record, error, phase) });
    this.setTimer = deps.setTimeout || setTimeout;
    this.clearTimer = deps.clearTimeout || clearTimeout;
    this.stallMs = deps.stallMs ?? STALL_MS;
    this.timeoutMs = deps.timeoutMs ?? TIMEOUT_MS;
    this.attempted = deps.attempted || new Set();
    this.record = null;
    this.closingForks = new Set();
    this._remove(this.privateRoot(cfg));
  }

  updateConfig(cfg, { invalidate = true } = {}) {
    const previousRoot = this.privateRoot(this.cfg);
    if (invalidate) this.discard('配置已变');
    this.cfg = cfg;
    if (previousRoot !== this.privateRoot(cfg)) {
      this._remove(previousRoot);
      this._remove(this.privateRoot(cfg));
    }
  }

  start(runtime) {
    const status = runtime.status();
    const sessionId = status.sessionId;
    if (this.record || typeof sessionId !== 'string' || !sessionId
        || this.attempted.has(sessionId) || !this.canPrepare(runtime)) return false;
    this.attempted.add(sessionId);
    const startedAt = this.now();
    const root = path.join(this.privateRoot(this.cfg), crypto.randomUUID());
    let record;
    let access;
    try {
      const relaySnapshot = this.getRelayHandoffs?.()?.capture(this.cfg);
      access = this._processAccess(root);
      record = this.prepare(runtime, { status, sessionId, startedAt, root, access });
      record = {
        sessionId,
        startedAt,
        relaySnapshot,
        root,
        access,
        proc: null,
        products: productsForWindow(this.cfg),
        results: new Map(),
        finalPaths: new Set(),
        settled: false,
        lastActivityAt: startedAt,
        failureReported: false,
        stallTimer: null,
        timeoutTimer: null,
        ...record,
      };
      record.completion = new Promise((resolve, reject) => {
        record.resolve = resolve;
        record.reject = reject;
      });
      record.completion.catch(() => {});
      this.record = record;
      this._watch(record);
      this.log(`${this.kind} 交接预写分叉已启动`);
      this.run(record);
      return true;
    } catch (error) {
      this._clearWatch(record);
      if (this.record === record) this.record = null;
      this._revoke(record?.access || access);
      this._remove(root);
      const failureRecord = { sessionId, startedAt, root, failureReported: false };
      this.log(`${this.kind} 交接预写分叉失败：准备阶段 name=${error?.name || 'Error'} code=${this.failures.reason(error, 'PREPARE_FAILED')}`);
      this.failures.diagnostic(failureRecord, error, 'prepare');
      this.failures.notify(failureRecord, error, 'prewrite_prepare_failed');
      return false;
    }
  }

  reconcile(runtime) {
    return !this.record || !this.drop(this.invalidReason(runtime, this.record));
  }

  drop(reason) {
    return Boolean(reason) && this.discard(reason);
  }

  canPrepare() { return true; }

  // Whether more happened in the window after the copy was taken than a plain wash carries, so
  // the prewrite no longer stands in for it. Asked only when a prewrite is handed out: it reads
  // the whole stretch since the copy, too much for every scheduling pass that asks isReady.
  staleReason() { return null; }

  failureDiagnostic() { return null; }

  retainFailureRecord() { return null; }

  isReady(runtime) {
    const record = this.record;
    return !!record?.settled && !!record.results.get(record.products[0].name)?.handoffPath
      && !record.finalPaths.size && !this.invalidReason(runtime, record);
  }

  availableForSwitch(runtime) {
    return this.isReady(runtime) || (this.record?.waitWhileQuotaHeld === true && this.reconcile(runtime));
  }

  startForQuota(runtime) {
    if (this.reconcile(runtime) && this.record) this.drop(this.staleReason(runtime, this.record));
    if (!this.record) {
      this.attempted.delete(runtime.status().sessionId);
      if (!this.start(runtime)) return null;
    }
    const record = this.record;
    if (!record) return null;
    record.waitWhileQuotaHeld = true;
    return {
      result: this.take(runtime).then(saved => Boolean(saved?.results.get(record.products[0].name)?.handoffPath)),
      cancel: () => {
        if (this.record === record) this.invalidateSession('额度停窗已结束');
      },
    };
  }

  async take(runtime, deadline) {
    if (!this.record || !this.reconcile(runtime)) return null;
    const record = this.record;
    let timer;
    if (!record.settled && record.products.length > 1 && deadline !== undefined) {
      const expire = () => {
        if (this.record !== record || record.settled || !this.reconcile(runtime)) return;
        const error = new Error('timeout');
        error.washReason = 'timeout';
        this.settle(record, error);
      };
      if (deadline <= Date.now()) expire();
      else timer = this.setTimer(expire, deadline - Date.now());
    }
    try {
      await record.completion;
      if (this.record !== record || !this.reconcile(runtime) || this.drop(this.staleReason(runtime, record))) return null;
      return record;
    } catch { return null; }
    finally { if (timer !== undefined) this.clearTimer(timer); }
  }

  activity(record) {
    if (!record?.settled) {
      record.lastActivityAt = this.now();
      record.activityWaiter?.();
    }
  }

  commit(record, { name, target }) {
    if (!record || this.record !== record || !record.settled) {
      throw new Error('handoff prewrite is unavailable');
    }
    if (record.products.find(product => product.name === name)?.role === 'opening') {
      this.getRelayHandoffs?.()?.remember(target, record.relaySnapshot);
    }
    this.fs.mkdirSync(path.dirname(target), { recursive: true });
    this.fs.renameSync(record.results.get(name).handoffPath, target);
    record.finalPaths.add(target);
  }

  currentProduct(record) { return record.products[record.results.size]; }

  finishRound(record, collect, sendNext) {
    const product = this.currentProduct(record);
    if (record.settled || !product) return;
    try {
      record.results.set(product.name, collect(product));
    } catch (error) {
      if (record.products.length === 1) { this.settle(record, error); return; }
      this._failProduct(record, product, error);
    }
    if (this.currentProduct(record)) { sendNext(); return; }
    // The files may be used before the child exits; keep the original deadline on the child.
    if (record.products.length > 1 && [...record.results.values()].some(result => result.handoffPath)) this.closingForks.add(record);
    record.proc.stdin.end();
    if (record.products.length > 1) this.settle(record, null);
  }

  _failProduct(record, product, error) {
    const reason = this.failures.reason(error, 'prewrite_failed');
    record.results.set(product.name, { error });
    this.log(`${this.kind} 交接预写产物没写成：${product.name} code=${reason}`);
  }

  processClosed(record, code) {
    if (this.closingForks.delete(record)) this._clearWatch(record);
    if (record.settled) return;
    if (code === 0 && !this.currentProduct(record)) { this.settle(record, null); return; }
    const error = new Error(`${this.kind} fork exited`);
    error.name = `${this.kind}ForkExit`;
    error.code = `EXIT_${code ?? 'UNKNOWN'}`;
    this.settle(record, error);
  }

  used(record) {
    if (!record || this.record !== record) return false;
    const elapsed = Math.max(0, this.now() - record.startedAt);
    this.record = null;
    this._clearWatch(record);
    record.cleanupAfterClose = true;
    this._revoke(record.access);
    this.cleanup(record);
    this._remove(record.root);
    this.log(`${this.kind} 交接预写已用上（${elapsed}ms）`);
    return true;
  }

  discard(reason, { clearPrivateRoot = false } = {}) {
    const record = this.record;
    if (!record) {
      if (clearPrivateRoot) this._remove(this.privateRoot(this.cfg), true);
      return false;
    }
    this.record = null;
    this._clearWatch(record);
    for (const target of record.finalPaths) {
      try { this.fs.unlinkSync(target); } catch (error) {
        if (error.code !== 'ENOENT') this.log(`交接预写正式文件清理失败：${error.message}`);
      }
      try { this.getRelayHandoffs?.()?.forget(target); }
      catch { this.log('交接预写切点文件清理失败'); }
    }
    if (!record.settled) {
      record.settled = true;
      record.reject(new Error(reason));
    }
    record.cleanupAfterClose = true;
    this._kill(record);
    this._revoke(record.access);
    this.cleanup(record);
    this._remove(record.root);
    if (clearPrivateRoot) this._remove(this.privateRoot(this.cfg), true);
    this.log(`${this.kind} 交接预写已作废：${reason}`);
    return true;
  }

  invalidateSession(reason = '会话已变') {
    if (this.record?.finalPaths.size) return false;
    return this.discard(reason);
  }

  destroy() {
    this.discard('后台退出');
    for (const record of this.closingForks) this._kill(record);
    this._remove(this.privateRoot(this.cfg));
  }

  settle(record, error) {
    if (record.settled) return;
    record.settled = true;
    this._clearWatch(record);
    if (record.products.length > 1) {
      for (const product of record.products.slice(record.results.size)) {
        this._failProduct(record, product, error);
      }
      const openingError = record.results.get(record.products[0].name).error;
      if (openingError) this.failures.notify(record, openingError);
      if ([...record.results.values()].some(result => result.handoffPath)) {
        if (error) this._kill(record);
        error = null;
      } else error = openingError;
    }
    if (error) {
      this.failures.notify(record, error);
      record.reject(error);
      record.cleanupAfterClose = true;
      this.failures.retain(record);
      this._kill(record);
      this._revoke(record.access);
      this.cleanup(record);
      this._remove(record.root);
      if (this.record === record) this.record = null;
      this.log(`${this.kind} 交接预写分叉失败：子进程未完成 name=${error?.name || 'Error'} code=${this.failures.reason(error, 'FORK_FAILED')}`);
      this.failures.diagnostic(record, error, 'run');
      return;
    }
    this._revoke(record.access);
    record.resolve(record);
    if (!record.results.get(record.products[0].name).error) {
      this.log(`${this.kind} 交接预写已写好（${Math.max(0, this.now() - record.startedAt)}ms）`);
      this.onReady();
    }
  }

  childEnvironment(env, access) {
    const child = mergeWindowEnvironment(process.env, this.cfg.env, env);
    if (!access.token) return child;
    delete child.MOUSECREW_CONFIG;
    child.MOUSECREW_TOKEN = access.token;
    const endpoint = this.cfg.crewMcp || this.cfg.todoMcp || this.cfg.browserMcp;
    if (endpoint?.url) child.MOUSECREW_URL = new URL(endpoint.url).origin;
    return child;
  }

  _watch(record) {
    const fail = reason => {
      if (this.record !== record || record.settled) return;
      const error = new Error(reason);
      error.prewriteReason = reason;
      this.settle(record, error);
    };
    timers.arm(record, {
      now: this.now, setTimer: this.setTimer, clearTimer: this.clearTimer,
      stallMs: this.stallMs, timeoutMs: this.timeoutMs,
      onStall: () => fail('prewrite_stalled'),
      onTimeout: () => {
        if (this.closingForks.has(record)) this._kill(record);
        else fail('prewrite_timeout');
      },
    });
  }

  _clearWatch(record) {
    timers.clear(record, this.clearTimer, this.closingForks.has(record));
  }

  _kill(record) {
    const closing = this.closingForks.delete(record);
    if (closing) this._clearWatch(record);
    if (record.proc?.exitCode === null && record.proc.signalCode == null) {
      try { record.proc.kill(closing ? 'SIGKILL' : 'SIGTERM'); } catch {}
    }
  }

  _processAccess(root) {
    const configDirectory = path.join(root, 'mcp');
    this.fs.mkdirSync(configDirectory, { recursive: true, mode: 0o700 });
    const token = this.scopedTokens
      ? this.scopedTokens.create(this.cfg.id, { active: false })
      : null;
    return { token, configDirectory, revoked: false };
  }

  _revoke(access) {
    if (!access || access.revoked) return;
    access.revoked = true;
    if (access.token) this.scopedTokens.revoke(access.token);
  }

  _remove(target, throwOnError = false) {
    try {
      this.fs.rmSync(target, {
        recursive: true, force: true, maxRetries: 3, retryDelay: 20,
      });
    } catch (error) {
      if (throwOnError) throw error;
      this.log(`交接预写清理失败：${error.message}`);
    }
  }

  cleanup() {}
}

module.exports = HandoffPrewrite;
