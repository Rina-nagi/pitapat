'use strict';

const protocol = require('./external-mcp-oauth-protocol');

const REFRESH_AHEAD_MS = 30_000;
const INVALID = '授权已失效，请重新在浏览器里授权。';

class ExternalMcpTokens {
  constructor({ store, authorization }) {
    this.store = store;
    this.authorization = authorization;
    this.refreshing = new Map();
    this.closed = false;
  }

  credentials(entry) {
    const snapshot = this.store.get(entry.id);
    if (snapshot.error) throw protocol.authError('无法读取私有 MCP 清单。');
    if (this.closed || snapshot.entry?.type !== 'url' || snapshot.entry.url !== entry.url) {
      throw protocol.authError('这项 MCP 的配置已经改变。');
    }
    return snapshot.entry.oauth;
  }

  bearer(entry) {
    const credentials = this.credentials(entry);
    return credentials?.invalid ? null : credentials?.tokens?.access_token;
  }

  async access(entry) {
    const credentials = this.credentials(entry);
    if (credentials?.invalid) throw protocol.authError(INVALID);
    const state = this.authorization.statusFor(entry.id, { ...entry, oauth: credentials });
    if (state) throw protocol.authError(state.reason);
    if (credentials?.tokens && credentials.expiresAt != null
      && credentials.expiresAt <= Date.now() + REFRESH_AHEAD_MS) {
      return (await this.refresh(entry, credentials)).tokens.access_token;
    }
    return credentials?.tokens?.access_token;
  }

  async run(entry, operation) {
    const used = await this.access(entry);
    try { return await operation(); }
    catch (error) {
      if (error.code !== 401) throw error;
      const current = this.credentials(entry);
      if (current?.invalid) throw protocol.authError(INVALID);
      if (current?.tokens?.access_token && current.tokens.access_token !== used) return operation();
      if (used) {
        if (!current?.tokens) throw protocol.authError('授权配置已经改变，请重新调用。');
        await this.refresh(entry, current);
        return operation();
      }
      if (this.authorization.statusFor(entry.id)?.state !== 'auth_required') throw error;
      throw protocol.authError('需要在浏览器里授权后才能使用这项 MCP。');
    }
  }

  refresh(entry, credentials) {
    const existing = this.refreshing.get(entry.id);
    if (existing?.revision === credentials.revision) return existing.promise;
    const flight = { revision: credentials.revision, abort: new AbortController() };
    flight.promise = this.renew(entry, credentials, flight.abort.signal).finally(() => {
      if (this.refreshing.get(entry.id) === flight) this.refreshing.delete(entry.id);
    });
    this.refreshing.set(entry.id, flight);
    return flight.promise;
  }

  async renew(entry, credentials, signal) {
    try {
      if (!credentials.tokens.refresh_token) throw protocol.authError(INVALID);
      const tokens = await protocol.refresh(credentials, signal);
      return this.store.setAuthorization(entry.id, entry.url, credentials.revision, protocol.withTokens(credentials, tokens));
    } catch (error) {
      if (credentials.tokens.refresh_token && !protocol.isAuthorizationRejected(error)) {
        throw protocol.authError('令牌暂时无法续期，请稍后再试。');
      }
      const current = this.credentials(entry);
      if (current?.revision === credentials.revision) {
        this.store.setAuthorization(entry.id, entry.url, credentials.revision, { ...credentials, invalid: true });
      }
      throw protocol.authError('令牌续期失败，授权已失效，请重新在浏览器里授权。');
    }
  }

  close() {
    this.closed = true;
    for (const flight of this.refreshing.values()) flight.abort.abort();
    this.refreshing.clear();
  }
}

module.exports = ExternalMcpTokens;
