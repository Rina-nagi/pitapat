const http = require('node:http');
const https = require('node:https');
const { readTokenSnapshot } = require('./require-token');
const { allowedDataPath, validHistoryBefore } = require('./HomeDataPath');
const { countHomeRequest } = require('./request-budget');
const getTailnetResolver = require('../../kit/core/tailnet/getTailnetResolver');
const addressLookup = require('../../kit/core/tailnet/addressLookup');

const TEXT_RESPONSE_LIMIT = 4 * 1024 * 1024;
const GET_PATHS = new Set([
  '/api/group/events?rooms=all', '/api/group/history?room=all&limit=200',
  '/api/group/history?room=all&limit=200&paged=1',
  '/api/dm/events', '/api/dm/pending',
]);

class HomeConnection {
  #identities = new WeakMap();
  #dmStream = null;

  constructor({ tokenFile, timeoutMs = 5000, homeGroupRoom = null, kind, tailnet = getTailnetResolver() }) {
    this.tokenFile = tokenFile;
    this.kind = kind;
    this.timeoutMs = timeoutMs;
    this.homeGroupRoom = homeGroupRoom;
    this.tailnet = tailnet;
  }

  currentIdentity() {
    return readTokenSnapshot(this.tokenFile).fileFingerprint;
  }

  // 请求来源只随本连接原样返回的对象保留；复制或重建对象不会继承。
  identityOf(value) {
    return this.#identities.get(value) ?? null;
  }

  dmStreamIdentity() {
    return this.#dmStream?.home ?? null;
  }

  _rememberIdentity(value, home) {
    if (value && typeof value === 'object') this.#identities.set(value, home);
    return value;
  }

  get(base, endpoint, signal, options = {}) {
    return this._request(base, endpoint, signal, { ...options, method: 'GET' });
  }

  post(base, endpoint, signal, body, options = {}) {
    return this._request(base, endpoint, signal, { ...options, method: 'POST', body });
  }

  put(base, endpoint, signal, body, options = {}) {
    return this._request(base, endpoint, signal, { ...options, method: 'PUT', body });
  }

  patch(base, endpoint, signal, body, options = {}) {
    return this._request(base, endpoint, signal, { ...options, method: 'PATCH', body });
  }

  delete(base, endpoint, signal, body, options = {}) {
    return this._request(base, endpoint, signal, { ...options, method: 'DELETE', body });
  }

  static validHistoryBefore(before) {
    return validHistoryBefore(before);
  }

  static isUploadPath(endpoint) {
    return typeof endpoint === 'string' && /^\/uploads\/[\w.-]+$/.test(endpoint) && !endpoint.includes('..');
  }

  download(base, endpoint, signal, options) {
    return this._request(base, endpoint, signal, { ...options, method: 'GET', binary: true });
  }

  async _request(base, endpoint, signal, { method, body, binary, onOpen, onEvent, originatingAgent, timeoutMs = this.timeoutMs }) {
    countHomeRequest();
    const route = this._route(base, endpoint, { method, body, binary });
    // 名字是 tailnet 的时候先问本机 Tailscale 要地址；问不到就带着码拒绝，
    // 不退回按名字连（fake-IP 代理下名字会被解析到假地址）。
    const target = await this.tailnet.resolve(route.url.hostname);
    if (target.code) throw Object.assign(new Error(target.code), { code: target.code });
    return this._exchange(route, signal, target, { body, binary, onOpen, onEvent, originatingAgent, timeoutMs });
  }

  _route(base, endpoint, { method, body, binary }) {
    let url;
    try {
      if (typeof endpoint !== 'string' || !endpoint.startsWith('/') || endpoint.startsWith('//')) throw new Error();
      url = new URL(endpoint, base);
      if (url.origin !== new URL(base).origin) throw new Error();
    } catch { throw Object.assign(new Error('unsupported_endpoint'), { code: 'unsupported_endpoint' }); }
    const exact = `${url.pathname}${url.search}`;
    const chat = method === 'POST' && exact === '/api/group/chat';
    const nativeAttachment = this.kind === 'mousecrew' && method === 'GET'
      && (/^\/api\/agent\/[^/]+\/attachment$/.test(url.pathname) || url.pathname === '/api/group/attachment')
      && [...url.searchParams.keys()].join(',') === 'path' && !!url.searchParams.get('path');
    const allowed = method === 'GET'
      ? (binary ? HomeConnection.isUploadPath(exact) || nativeAttachment : GET_PATHS.has(exact))
      : method === 'POST' && (chat || exact === '/api/group/post' || exact === '/api/agents/presence'
        || exact === '/api/group/roster' || /^\/api\/dm\/[\w-]+\/(?:ack|post)$/.test(exact));
    const dataAllowed = !binary && allowedDataPath(method, url, this.homeGroupRoom, this.kind, body);
    if (!allowed && !dataAllowed) throw Object.assign(new Error('unsupported_endpoint'), { code: 'unsupported_endpoint' });
    return { url, exact, chat, nativeAttachment, dataAllowed, binary, method };
  }

  _exchange({ url, exact, chat, nativeAttachment, dataAllowed, binary, method }, signal, target, { body, onOpen, onEvent, originatingAgent, timeoutMs }) {
    return new Promise((resolve, reject) => {
      const fail = (code, details) => reject(Object.assign(new Error(code), { code, ...details }));
      let token, source;
      try {
        const snapshot = readTokenSnapshot(this.tokenFile);
        token = snapshot.token;
        source = { home: snapshot.fileFingerprint };
        if (typeof token !== 'string' || !token.trim() || /[\r\n]/.test(token)) throw new Error();
      } catch { return fail('token_unreadable'); }
      if (signal.aborted) return fail('aborted');
      let request, response, headerTimer, rejection;
      let settled = false;
      // 连上过没有（TCP/TLS 握手完成，或者复用的连接本来就开着）：请求可能已经落到那头。
      // 三个码（network / timeout / disconnected）照 main 不动，这一样只当错误上的 connected 字段
      // 往下传，谁要区分「没发出去」和「说不清」就自己读它（现在只有建项目那一路读）。
      let connected = false;
      const finish = (code, result) => {
        if (settled) return;
        settled = true;
        if (this.#dmStream === source) this.#dmStream = null;
        clearTimeout(headerTimer);
        signal.removeEventListener('abort', aborted);
        response?.destroy();
        request?.destroy();
        if (rejection) fail(rejection.statusCode === 401 ? 'unauthorized' : `http_${rejection.statusCode}`, rejection);
        else if (code) {
          // 连不上就问过的地址不能再信：下次重新问 Tailscale（设备可能换了地址）。
          if (code === 'network' || code === 'timeout') this.tailnet.forget(url.hostname);
          fail(code, code === 'network' || code === 'timeout' ? { connected } : undefined);
        } else resolve(result);
      };
      const aborted = () => finish('aborted');
      signal.addEventListener('abort', aborted, { once: true });
      try {
        const payload = body === undefined ? undefined : JSON.stringify(body);
        request = (url.protocol === 'https:' ? https : http).request(url, {
          method,
          // 名字照旧（Host 头和证书都验它），只是解析出来的地址换成问到的 100.x。
          ...(target.address ? { lookup: addressLookup(target.address, target.family) } : {}),
          headers: { Authorization: `Bearer ${token}`,
            ...(originatingAgent === undefined ? {} : { 'X-Mousecrew-Agent': originatingAgent }),
            ...(payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }) },
        }, incoming => {
          response = incoming;
          connected = true;
          clearTimeout(headerTimer);
          // Group SSE has no heartbeat; silence is not a disconnected stream.
          incoming.setTimeout(onEvent ? 0 : timeoutMs, () => finish('timeout'));
          if (incoming.statusCode < 200 || incoming.statusCode >= 300) {
            // The roster push also keeps the upstream error verbatim: a rejected
            // roster (e.g. over the server's entry cap) must surface why, and
            // only this POST joins chat and data paths in reading the body.
            const readsRejectionBody = chat || dataAllowed || exact === '/api/group/roster';
            if (!readsRejectionBody) {
              return finish(incoming.statusCode === 401 ? 'unauthorized' : `http_${incoming.statusCode}`);
            }
            rejection = { statusCode: incoming.statusCode };
            incoming.setEncoding('utf8');
            let text = '', length = 0;
            incoming.on('data', chunk => {
              length += Buffer.byteLength(chunk);
              if (length > 16 * 1024) return finish();
              text += chunk;
            });
            incoming.on('end', () => {
              if (settled) return;
              try {
                const parsed = JSON.parse(text);
                const redacted = JSON.parse(JSON.stringify(parsed).replaceAll(token, '[redacted]'));
                rejection.upstreamBody = redacted;
                if (typeof redacted?.error === 'string') rejection.upstreamError = redacted.error.slice(0, 300);
              } catch {}
              finish();
            });
            incoming.on('error', () => finish());
            incoming.on('close', () => finish());
            return;
          }
          if (binary && nativeAttachment && incoming.statusCode !== 200) return finish(`http_${incoming.statusCode}`);
          if (onEvent && !String(incoming.headers['content-type']).startsWith('text/event-stream')) return finish('invalid_stream');
          if (!binary) incoming.setEncoding('utf8');
          let buffer = '', bytes = 0;
          const chunks = [];
          if (onEvent && exact === '/api/dm/events') this.#dmStream = source;
          try { onOpen?.(incoming.headers); } catch { return finish('receive_failed'); }
          incoming.on('data', chunk => {
            if (settled) return;
            bytes += Buffer.byteLength(chunk);
            if (binary) {
              if (bytes > 32 * 1024 * 1024) return finish('response_too_large');
              chunks.push(chunk);
              return;
            }
            buffer += chunk;
            if (buffer.length > TEXT_RESPONSE_LIMIT) return finish('response_too_large');
            if (!onEvent) return;
            let boundary;
            while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
              const frame = buffer.slice(0, boundary.index);
              buffer = buffer.slice(boundary.index + boundary[0].length);
              const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
              if (!data) continue;
              let event;
              try { event = JSON.parse(data); } catch { return finish('invalid_json'); }
              try { onEvent(this._rememberIdentity(event, source.home)); } catch { return finish('receive_failed'); }
            }
          });
          incoming.on('end', () => {
            if (onEvent) return finish('disconnected');
            if (binary && nativeAttachment && !incoming.complete) return finish('incomplete_response');
            if (binary) return finish(null, Buffer.concat(chunks));
            let result;
            try { result = buffer ? JSON.parse(buffer) : null; } catch { return finish('invalid_json'); }
            if (exact === '/api/dm/pending' && Array.isArray(result?.pending)) {
              for (const event of result.pending) this._rememberIdentity(event, source.home);
            }
            finish(null, this._rememberIdentity(result, source.home));
          });
          incoming.on('error', () => finish('network'));
          incoming.on('close', () => finish('disconnected'));
        });
        headerTimer = setTimeout(() => finish('timeout'), timeoutMs);
        request.on('socket', socket => {
          // 复用的连接已经连着了（remoteAddress 有值）就直接算连上；新开的要等握手完成。
          if (socket.remoteAddress) { connected = true; return; }
          socket.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', () => { connected = true; });
        });
        request.on('error', () => finish('network'));
        request.end(payload);
      } catch { finish('network'); }
    });
  }
}

module.exports = HomeConnection;
module.exports.TEXT_RESPONSE_LIMIT = TEXT_RESPONSE_LIMIT;
