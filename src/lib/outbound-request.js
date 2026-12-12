'use strict';

class OutboundRequestError extends Error {
  constructor(code, status, cause) {
    super(`outbound request failed: ${code}`);
    this.name = 'OutboundRequestError';
    this.code = code;
    if (status !== undefined) this.status = status;
    if (cause !== undefined) this.cause = cause;
  }
}

const failure = (code, status, cause) => new OutboundRequestError(code, status, cause);

async function outboundRequest({
  fetch = globalThis.fetch, url, method = 'GET', headers, body,
  redirect = 'follow', timeoutMs, idleTimeoutMs = null, maxBytes = null, signal = null,
}) {
  const valid = value => Number.isFinite(value) && value > 0;
  if ((timeoutMs !== undefined && !valid(timeoutMs)) || (timeoutMs === undefined && !valid(idleTimeoutMs))) {
    throw Object.assign(new TypeError('timeoutMs or idleTimeoutMs is required'), { code: 'bad_timeout' });
  }
  if (idleTimeoutMs !== null && !valid(idleTimeoutMs)) {
    throw Object.assign(new TypeError('idleTimeoutMs must be positive'), { code: 'bad_timeout' });
  }
  if (signal?.aborted) throw failure('cancelled');
  const controller = new AbortController();
  const halt = () => controller.abort();
  const abortedCode = () => (controller.signal.aborted ? (signal?.aborted ? 'cancelled' : 'timeout') : null);
  signal?.addEventListener('abort', halt, { once: true });
  const totalTimer = timeoutMs === undefined ? null : setTimeout(halt, timeoutMs);
  let idleTimer = null, response, reader = null, text = null, bodyTaken = false, closed = false, completed = false;
  const armIdle = () => {
    if (idleTimeoutMs === null || closed) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(halt, idleTimeoutMs);
  };
  const close = async () => {
    if (closed) return;
    closed = true;
    clearTimeout(totalTimer);
    clearTimeout(idleTimer);
    signal?.removeEventListener('abort', halt);
    if (completed) return;
    controller.abort();
    try {
      if (reader) await reader.cancel();
      else if (response?.body) await response.body.cancel();
    } catch {}
  };
  const stream = async function* () {
    if (bodyTaken) throw failure('body_used', response?.status);
    bodyTaken = true;
    try {
      const declared = Number(response.headers.get('content-length'));
      if (maxBytes !== null && Number.isFinite(declared) && declared > maxBytes) throw failure('too_large', response.status);
      if (response.body) {
        reader = response.body.getReader();
        let size = 0;
        for (;;) {
          let chunk;
          try { chunk = await reader.read(); }
          catch (error) { throw failure(abortedCode() || 'broken_body', response.status, error); }
          if (chunk.done) break;
          size += chunk.value.byteLength;
          if (maxBytes !== null && size > maxBytes) throw failure('too_large', response.status);
          armIdle();
          yield Buffer.from(chunk.value);
        }
      }
      if (signal?.aborted) throw failure('cancelled');
      completed = true;
    } finally {
      await close();
    }
  };
  armIdle();
  try {
    try { response = await fetch(url, { method, headers, body, redirect, signal: controller.signal }); }
    catch (error) { throw failure(abortedCode() || 'unreachable', undefined, error); }
    const aborted = abortedCode();
    if (aborted) throw failure(aborted);
    return {
      status: response.status, ok: response.ok, headers: response.headers, close, stream,
      text: async () => {
        if (text !== null) return text;
        const chunks = [];
        for await (const chunk of stream()) chunks.push(chunk);
        text = Buffer.concat(chunks).toString('utf8');
        return text;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

function outboundWebSocket({ url, headers, timeoutMs, maxBytes, signal = null }) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    return Promise.reject(Object.assign(new TypeError('positive timeoutMs and maxBytes are required'), { code: 'bad_timeout' }));
  }
  if (signal?.aborted) return Promise.reject(failure('cancelled'));
  const WebSocket = require('ws');
  return new Promise((resolve, reject) => {
    let socket, timer, settled = false;
    const clear = () => { clearTimeout(timer); signal?.removeEventListener('abort', cancel); };
    const fail = error => {
      if (settled) return;
      settled = true;
      clear();
      reject(error);
      socket?.terminate();
    };
    const cancel = () => fail(failure('cancelled'));
    try { socket = new WebSocket(url, { headers, maxPayload: maxBytes, followRedirects: false }); }
    catch (error) { fail(failure('unreachable', undefined, error)); return; }
    const onError = error => fail(failure('unreachable', undefined, error));
    socket.on('error', onError);
    socket.once('close', () => { socket.removeListener('error', onError); fail(failure('closed')); });
    socket.once('unexpected-response', (_request, response) => {
      response.resume();
      fail(failure('handshake_rejected', response.statusCode));
    });
    socket.once('open', () => {
      if (settled) { socket.terminate(); return; }
      settled = true;
      clear();
      socket.removeListener('error', onError);
      resolve(socket);
    });
    timer = setTimeout(() => fail(failure('timeout')), timeoutMs);
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}

module.exports = outboundRequest;
module.exports.OutboundRequestError = OutboundRequestError;
module.exports.webSocket = outboundWebSocket;
