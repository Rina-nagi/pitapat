'use strict';

const ExternalMcpClient = require('./ExternalMcpClient');
const { mergeWindowEnvironment } = require('./window-env');
const withoutWindowAccess = require('../../kit/core/background/withoutWindowAccess');
const ExternalMcpCommandTransport = require('./ExternalMcpCommandTransport');
const connectExternalUrl = require('./ExternalMcpUrlClient');
const failureReason = require('./external-mcp-failure');
const { secretValues, allowedForWindow } = require('./external-mcp-entry');

const CONNECT_TIMEOUT_MS = 10_000;
const MAX_TOOLS = 10_000;
const MAX_PAGES = 100;

function keyFor(token, entryId) {
  return `${token}\u0000${entryId}`;
}

class ExternalMcpHub {
  constructor({ store, manager, dataDir, scopedTokens, tokens, authorization } = {}) {
    this.store = store;
    this.tokens = tokens;
    this.authorization = authorization;
    this.manager = manager;
    this.dataDir = dataDir;
    this.scopedTokens = scopedTokens;
    this.records = new Map();
    this.windows = new Map();
    this.closing = new Set();
    this.statuses = new Map();
    this.revokedTokens = new Set();
    this.closed = false;
    this._unsubscribe = scopedTokens?.onRevoke?.(token => this.closeToken(token)) || null;
  }

  statusFor(id, entry) {
    return this.authorization.statusFor(id, entry) || this.statuses.get(id) || { state: 'never', reason: null };
  }

  resetAuthorization(id) {
    for (const [token, window] of this.windows) {
      window.discovery?.delete(id);
      this.closeWindowEntry(token, id);
    }
    this.statuses.delete(id);
  }

  registerWindow(entries, cfg, token) {
    if (!token || this.closed || this.revokedTokens.has(token) || this.windows.has(token)) return;
    this.windows.set(token, {
      entryIds: new Set(entries.map(entry => entry.id)), cfg: { ...cfg }, discovery: null,
    });
  }

  entryFor(token, id) {
    if (!this.windows.get(token)?.entryIds.has(id)) return null;
    return this.records.get(keyFor(token, id))?.entry || this.store.get(id).entry;
  }

  async listTools(id, token) {
    const window = this.windows.get(token);
    const discovery = this.prepareWindow(token).get(id);
    if (!this.records.get(keyFor(token, id))?.ready) await discovery;
    const record = await this.connectionFor(this.store.get(id).entry, window.cfg, token);
    return record.tools;
  }

  prepareWindow(token) {
    const window = this.windows.get(token);
    if (!window || this.closed || this.revokedTokens.has(token)) {
      throw Object.assign(new Error('window token is gone'), { code: 'token_revoked' });
    }
    if (window.discovery) return window.discovery;
    window.discovery = new Map();
    const entries = new Map(this.store.read().entries.map(entry => [entry.id, entry]));
    for (const id of window.entryIds) {
      const connecting = this.connectionFor(entries.get(id), window.cfg, token);
      window.discovery.set(id, connecting);
      connecting.catch(() => { /* 状态已经记在这一项上 */ });
    }
    return window.discovery;
  }

  async callTool(id, token, params, signal) {
    const window = this.windows.get(token);
    if (!window) throw Object.assign(new Error('window token is gone'), { code: 'token_revoked' });
    const entry = this.store.get(id).entry;
    const invoke = async () => {
      const record = await this._connectionFor(entry, window.cfg, token);
      return record.client.callTool(params, undefined, { signal });
    };
    return entry?.type === 'url' ? this.tokens.run(entry, invoke) : invoke();
  }

  connectionFor(entry, cfg, token) {
    const connect = () => this._connectionFor(entry, cfg, token);
    return entry?.type === 'url' ? this.tokens.run(entry, connect) : connect();
  }

  _connectionFor(entry, cfg, token) {
    if (this.closed || this.revokedTokens.has(token)) {
      return Promise.reject(Object.assign(new Error('window token is gone'), { code: 'token_revoked' }));
    }
    const currentCfg = this.manager?.get ? this.manager.get(cfg.id) : cfg;
    if (!allowedForWindow(entry, currentCfg) || !this.windows.get(token)?.entryIds.has(entry.id)) {
      return Promise.reject(Object.assign(new Error('external MCP is not available for this session'), { code: 'forbidden' }));
    }
    const key = keyFor(token, entry.id);
    const existing = this.records.get(key);
    if (existing?.ready) return Promise.resolve(existing);
    if (existing?.connecting) return existing.connecting;
    const record = {
      key, token, entry, cfg, agent: cfg.id, ready: false, cancelled: false,
      abort: new AbortController(), client: null, transport: null,
      timedOut: false, handled: false, closePromise: null,
    };
    this.records.set(key, record);
    record.connecting = this._connect(record).then(() => {
      record.ready = true;
      return record;
    });
    return record.connecting;
  }

  async _connect(record) {
    const timer = setTimeout(() => {
      record.timedOut = true;
      record.abort.abort();
    }, CONNECT_TIMEOUT_MS);
    try {
      const connected = await this._open(record);
      record.client = connected.client;
      record.transport = connected.transport;
      if (record.cancelled) {
        await this._closeRecord(record);
        throw Object.assign(new Error('window token is gone'), { code: 'token_revoked' });
      }
      record.tools = await this._listAllTools(record.client, record.abort.signal);
      this.statuses.set(record.entry.id, { state: 'connected', reason: null });
    } catch (error) {
      if (!record.cancelled && !this.revokedTokens.has(record.token)) this._failed(record, error);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async _open(record) {
    if (record.entry.type === 'command') {
      const base = this.scopedTokens.processEnvironment(record.token);
      if (!base) throw new Error('会话启动环境还没准备好');
      const env = mergeWindowEnvironment(withoutWindowAccess(base), record.entry.env);
      const transport = new ExternalMcpCommandTransport({
        command: record.entry.command,
        args: record.entry.args,
        cwd: record.cfg.workDir,
        env,
        directory: this.dataDir,
      });
      record.transport = transport;
      const client = this._client(record);
      const abort = () => { transport.close().catch(() => { /* 连接正在收 */ }); };
      record.abort.signal.addEventListener('abort', abort, { once: true });
      try {
        await client.connect(transport);
      } finally {
        record.abort.signal.removeEventListener('abort', abort);
      }
      return { client, transport };
    }
    const connected = await connectExternalUrl({
      url: record.entry.url,
      headers: record.entry.headers,
      authorization: () => this.tokens.bearer(record.entry),
      noticeUnauthorized: response => this.authorization.noticeUnauthorized(record.entry, response, record.abort.signal),
      signal: record.abort.signal,
    });
    this._watch(connected.client, record);
    return connected;
  }

  _client(record) {
    const client = new ExternalMcpClient();
    this._watch(client, record);
    return client;
  }

  _watch(client, record) {
    client.onclose = () => {
      if (!record.ready || record.cancelled || record.handled || this.records.get(record.key) !== record) return;
      record.handled = true;
      this.records.delete(record.key);
      this.statuses.set(record.entry.id, { state: 'failed', reason: '外部 MCP 断开了' });
      this._closeRecord(record);
    };
  }

  async _listAllTools(client, signal) {
    const tools = [];
    let cursor;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await client.listTools(cursor ? { cursor } : undefined, { signal });
      tools.push(...(result.tools || []));
      if (tools.length > MAX_TOOLS) throw new Error('external MCP returned too many tools');
      cursor = result.nextCursor;
      if (!cursor) return tools;
    }
    throw new Error('external MCP tool list did not end');
  }

  _failed(record, error) {
    if (record.handled) return;
    record.handled = true;
    const reason = failureReason({
      error,
      transport: record.transport,
      timedOut: record.timedOut,
      secrets: [...secretValues(record.entry), ...secretValues(this.store.get(record.entry.id).entry)],
    });
    this.statuses.set(record.entry.id, { state: 'failed', reason });
    this.records.delete(record.key);
    this._closeRecord(record);
  }

  closeToken(token) {
    if (!token) return;
    this.revokedTokens.add(token);
    this.windows.delete(token);
    if (this.revokedTokens.size > 2000) {
      this.revokedTokens.delete(this.revokedTokens.values().next().value);
    }
    for (const record of [...this.records.values()]) {
      if (record.token !== token) continue;
      record.cancelled = true;
      this.records.delete(record.key);
      this._closeRecord(record);
    }
  }

  closeWindowEntry(token, entryId) {
    const record = this.records.get(keyFor(token, entryId));
    if (!record) return;
    record.cancelled = true;
    this.records.delete(record.key);
    this._closeRecord(record);
  }

  sync() {
    const snapshot = this.store.read();
    this.authorization.sync(snapshot.entries);
    if (snapshot.error) {
      for (const record of [...this.records.values()]) {
        record.cancelled = true;
        this._closeRecord(record);
      }
      this.records.clear();
      return;
    }
    const entries = new Map(snapshot.entries.map(entry => [entry.id, entry]));
    for (const record of [...this.records.values()]) {
      const entry = entries.get(record.entry.id);
      const cfg = this.manager?.get?.(record.agent) || record.cfg;
      if (!allowedForWindow(entry, cfg) || (record.entry.type === 'url' && record.entry.url !== entry.url)) {
        record.cancelled = true;
        this.records.delete(record.key);
        this._closeRecord(record);
      }
    }
    for (const id of this.statuses.keys()) {
      if (!entries.has(id)) this.statuses.delete(id);
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this._unsubscribe?.();
    this.windows.clear();
    const records = [...this.records.values()];
    this.records.clear();
    for (const record of records) record.cancelled = true;
    for (const record of records) this._closeRecord(record);
    await Promise.all(this.closing);
  }

  _closeRecord(record) {
    if (record.closePromise) return record.closePromise;
    record.cancelled = true;
    record.abort.abort();
    const closing = record.client
      ? record.client.close().catch(() => { /* 已经关了 */ })
      : record.transport?.close() || Promise.resolve();
    record.closePromise = closing;
    this.closing.add(closing);
    closing.finally(() => this.closing.delete(closing));
    return closing;
  }
}

module.exports = ExternalMcpHub;
module.exports.keyFor = keyFor;