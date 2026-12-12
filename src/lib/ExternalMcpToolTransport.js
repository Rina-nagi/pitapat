'use strict';

const CALL_ID_PREFIX = 'tool-call:';

class ExternalMcpToolTransport {
  constructor(transport) {
    this.transport = transport;
    this.pending = new Map();
    this.nextId = 0;
  }

  get sessionId() { return this.transport.sessionId; }
  setProtocolVersion(version) { this.transport.setProtocolVersion?.(version); }
  send(message, options) { return this.transport.send(message, options); }
  close() { return this.transport.close(); }

  start() {
    this.transport.onmessage = (message, extra) => {
      if (typeof message.id === 'string' && message.id.startsWith(CALL_ID_PREFIX) && !message.method) {
        this.receive(message);
      } else this.onmessage?.(message, extra);
    };
    this.transport.onerror = error => this.onerror?.(error);
    this.transport.onclose = () => {
      for (const id of this.pending.keys()) this.reject(id, new Error('external MCP connection closed'));
      this.onclose?.();
    };
    return this.transport.start();
  }

  request(request, resultSchema, options) {
    return new Promise((resolve, reject) => {
      const signal = options?.signal;
      signal?.throwIfAborted();
      const id = `${CALL_ID_PREFIX}${this.nextId++}`;
      const abort = () => this.cancel(id);
      const sendOptions = {
        relatedRequestId: options?.relatedRequestId,
        resumptionToken: options?.resumptionToken,
        onresumptiontoken: options?.onresumptiontoken,
      };
      this.pending.set(id, { resolve, reject, resultSchema, signal, abort, sendOptions });
      signal?.addEventListener('abort', abort, { once: true });
      this.transport.send({ ...request, jsonrpc: '2.0', id }, sendOptions).catch(error => this.reject(id, error));
    });
  }

  take(id) {
    const pending = this.pending.get(id);
    if (!pending) return null;
    this.pending.delete(id);
    pending.signal?.removeEventListener('abort', pending.abort);
    return pending;
  }

  reject(id, error) {
    this.take(id)?.reject(error);
  }

  receive(message) {
    const pending = this.take(message.id);
    if (!pending) return;
    if (message.error) {
      pending.reject(Object.assign(new Error(message.error.message), {
        code: message.error.code, data: message.error.data,
      }));
      return;
    }
    try { pending.resolve(pending.resultSchema.parse(message.result)); }
    catch (error) { pending.reject(error); }
  }

  cancel(id) {
    const pending = this.take(id);
    if (!pending) return;
    this.transport.send({
      jsonrpc: '2.0', method: 'notifications/cancelled',
      params: { requestId: id, reason: '调用已取消' },
    }, pending.sendOptions).catch(error => this.onerror?.(error));
    pending.reject(Object.assign(new Error('调用已取消'), { code: 'ABORT_ERR' }));
  }
}

module.exports = ExternalMcpToolTransport;
