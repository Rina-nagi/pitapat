'use strict';

const crypto = require('node:crypto');
const protocol = require('./external-mcp-oauth-protocol');

const PENDING_MS = 10 * 60 * 1000;
const REQUIRED = '需要在浏览器里授权。';
const CHANGED = '这次授权已取消或已经改变，请回到 Pitapat 重新授权。';

class ExternalMcpAuthorization {
  constructor({ store, port, onAuthorized }) {
    this.store = store;
    this.port = port;
    this.onAuthorized = onAuthorized;
    this.pending = new Map();
    this.states = new Map();
    this.closed = false;
  }

  entry(id) {
    const snapshot = this.store.get(id);
    if (snapshot.error) throw protocol.authError('无法读取私有 MCP 清单。');
    if (snapshot.entry?.type !== 'url') throw protocol.authError('找不到这项网址型 MCP。');
    return snapshot.entry;
  }

  current(pending) {
    const entry = this.store.get(pending.id).entry;
    return !this.closed && this.pending.get(pending.id) === pending
      && Date.now() < pending.expiresAt && entry?.type === 'url' && entry.url === pending.url;
  }

  requireCurrent(pending) {
    if (!this.current(pending)) throw protocol.authError(CHANGED);
  }

  setState(entry, state, reason, resourceMetadataUrl) {
    this.states.set(entry.id, { url: entry.url, state, reason, resourceMetadataUrl });
  }

  async begin(id) {
    const entry = this.entry(id);
    const status = this.states.get(id);
    const resourceMetadataUrl = (status?.url === entry.url ? status.resourceMetadataUrl : undefined)
      || entry.oauth?.server?.resourceMetadataUrl;
    this.cancel(id);
    const pending = {
      id, url: entry.url, state: crypto.randomBytes(32).toString('base64url'),
      expiresAt: Date.now() + PENDING_MS, abort: new AbortController(), consumed: false,
      revision: entry.oauth?.revision ?? null, resourceMetadataUrl,
    };
    this.pending.set(id, pending);
    try {
      if (entry.oauth) {
        pending.revision = this.store.setAuthorization(id, entry.url, pending.revision, {
          ...entry.oauth, tokens: undefined, expiresAt: null, invalid: false,
        }).revision;
      }
      return await this.start(pending);
    } catch (error) {
      if (this.current(pending)) {
        this.pending.delete(id);
        const reason = error.code === 'external_mcp_authorization_failed' ? error.message : '未能开始浏览器授权，请检查服务后重试。';
        this.setState(entry, 'auth_required', reason, pending.resourceMetadataUrl);
        throw protocol.authError(reason);
      }
      throw protocol.authError(CHANGED);
    }
  }

  async start(pending) {
    const server = await protocol.discover(pending.url, pending.abort.signal, pending.resourceMetadataUrl);
    this.requireCurrent(pending);
    const redirect = protocol.redirectUri(this.port());
    const clientInformation = await protocol.clientFor(server, redirect, pending.abort.signal);
    this.requireCurrent(pending);
    const result = await protocol.start(server, clientInformation, redirect, pending.state);
    this.requireCurrent(pending);
    const credentials = this.store.setAuthorization(pending.id, pending.url, pending.revision, {
      server, clientInformation,
    });
    Object.assign(pending, {
      revision: credentials.revision, credentials, redirect,
      authorizationUrl: result.authorizationUrl.href, codeVerifier: result.codeVerifier,
    });
    return { url: pending.authorizationUrl, expiresAt: pending.expiresAt };
  }

  cancel(id) {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    pending.abort.abort();
    const entry = this.store.get(id).entry;
    if (entry?.type === 'url' && entry.url === pending.url) {
      this.setState(entry, 'auth_required', REQUIRED, pending.resourceMetadataUrl);
    }
  }

  expire(pending) {
    this.pending.delete(pending.id);
    pending.abort.abort();
    this.setState(pending, 'auth_required', '10 分钟没有收到授权结果，请重新授权。', pending.resourceMetadataUrl);
  }

  async callback(query) {
    const state = typeof query.state === 'string' ? query.state : null;
    const pending = [...this.pending.values()].find(pending => pending.state === state);
    if (!pending || pending.consumed || !pending.authorizationUrl) return '这条授权链接无效或已经使用，请回到 Pitapat 重新授权。';
    if (Date.now() >= pending.expiresAt) {
      this.expire(pending);
      return '这次授权已经超过 10 分钟，请回到 Pitapat 重新授权。';
    }
    if (!this.current(pending)) return CHANGED;
    pending.consumed = true;
    if (Object.hasOwn(query, 'error') || typeof query.code !== 'string' || !query.code) {
      this.pending.delete(pending.id);
      this.setState(pending, 'auth_required', Object.hasOwn(query, 'error') ? '你拒绝了这次授权，可以重新授权。' : '没有收到授权码，请重新授权。', pending.resourceMetadataUrl);
      return Object.hasOwn(query, 'error') ? '没有完成授权，请回到 Pitapat 重试。' : '没有收到授权码，请回到 Pitapat 重试。';
    }
    return this.finish(pending, query.code);
  }

  async finish(pending, code) {
    try {
      this.requireCurrent(pending);
      const tokens = await protocol.exchange(pending.credentials, code, pending.codeVerifier, pending.redirect, pending.abort.signal);
      this.requireCurrent(pending);
      this.store.setAuthorization(pending.id, pending.url, pending.revision, protocol.withTokens(pending.credentials, tokens));
      this.pending.delete(pending.id);
      this.states.delete(pending.id);
      this.onAuthorized(pending.id);
      return '授权好了，可以回到 Pitapat。';
    } catch {
      if (!this.current(pending)) return CHANGED;
      this.pending.delete(pending.id);
      this.setState(pending, 'auth_required', '换取令牌失败，请重新在浏览器里授权。', pending.resourceMetadataUrl);
      return '换取令牌失败，请回到 Pitapat 重新授权。';
    }
  }

  links(id) {
    this.entry(id);
    this.statusFor(id);
    const pending = this.pending.get(id);
    return { links: pending?.authorizationUrl && !pending.consumed ? [pending.authorizationUrl] : [] };
  }

  statusFor(id, entry = this.store.get(id).entry) {
    if (entry?.type !== 'url') return null;
    const pending = this.pending.get(id);
    if (pending && Date.now() >= pending.expiresAt) this.expire(pending);
    else if (pending?.url === entry.url) return { state: 'auth_pending', reason: '正在等待浏览器里的授权结果。' };
    if (entry.oauth?.invalid) return { state: 'auth_invalid', reason: '授权已失效，请重新在浏览器里授权。' };
    const status = this.states.get(id);
    if (status?.url === entry.url) return { state: status.state, reason: status.reason };
    return entry.oauth && !entry.oauth.tokens ? { state: 'auth_required', reason: REQUIRED } : null;
  }

  async noticeUnauthorized(entry, response, signal) {
    const before = this.store.get(entry.id).entry;
    if (this.closed || before?.url !== entry.url || before.oauth?.tokens) return;
    const { resourceMetadataUrl } = protocol.challenge(response);
    if (!resourceMetadataUrl) return;
    try { await protocol.discover(entry.url, signal, resourceMetadataUrl); }
    catch { return; }
    const current = this.store.get(entry.id).entry;
    if (this.closed || current?.url !== entry.url || current.oauth?.revision !== before.oauth?.revision || current.oauth?.tokens) return;
    this.setState(entry, 'auth_required', REQUIRED, resourceMetadataUrl.href);
  }

  sync(entries) {
    const urls = new Map(entries.filter(entry => entry.type === 'url').map(entry => [entry.id, entry.url]));
    for (const [id, pending] of this.pending) {
      if (urls.get(id) === pending.url) continue;
      this.pending.delete(id);
      pending.abort.abort();
    }
    for (const [id, status] of this.states) {
      if (urls.get(id) !== status.url) this.states.delete(id);
    }
  }

  close() {
    this.closed = true;
    for (const pending of this.pending.values()) pending.abort.abort();
    this.pending.clear();
    this.states.clear();
  }
}

module.exports = ExternalMcpAuthorization;
