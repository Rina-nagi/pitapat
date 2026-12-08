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

async function dropBody(response) {
  if (!response || !response.body) return;
  try { await response.body.cancel(); } catch {}
}

async function readText(response, { maxBytes, abortedCode }) {
  const declared = Number(response.headers.get('content-length'));
  if (maxBytes !== null && Number.isFinite(declared) && declared > maxBytes) {
    await dropBody(response);
    throw failure('too_large', response.status);
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    let chunk;
    try { chunk = await reader.read(); }
    catch (error) { throw failure(abortedCode() || 'broken_body', response.status, error); }
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (maxBytes !== null && size > maxBytes) {
      try { await reader.cancel(); } catch {}
      throw failure('too_large', response.status);
    }
    chunks.push(chunk.value);
  }
  return Buffer.concat(chunks.map(chunk => Buffer.from(chunk)), size).toString('utf8');
}

async function outboundRequest({
  fetch = globalThis.fetch, url, method = 'GET', headers, body,
  redirect = 'follow', timeoutMs, maxBytes = null, signal = null,
}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw Object.assign(new TypeError('timeoutMs is required'), { code: 'bad_timeout' });
  }
  if (signal?.aborted) throw failure('cancelled');
  const controller = new AbortController();
  const halt = () => controller.abort();
  const abortedCode = () => (controller.signal.aborted ? (signal?.aborted ? 'cancelled' : 'timeout') : null);
  signal?.addEventListener('abort', halt, { once: true });
  const timer = setTimeout(halt, timeoutMs);
  let response;
  let text = null;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', halt);
    if (text !== null) return;
    controller.abort();
    await dropBody(response);
  };
  try {
    try {
      response = await fetch(url, { method, headers, body, redirect, signal: controller.signal });
    } catch (error) {
      throw failure(controller.signal.aborted ? abortedCode() : 'unreachable', undefined, error);
    }
    const aborted = abortedCode();
    if (aborted) throw failure(aborted);
    return {
      status: response.status,
      ok: response.ok,
      headers: response.headers,
      close,
      text: async () => {
        if (text !== null) return text;
        text = await readText(response, { maxBytes, abortedCode });
        if (signal?.aborted) throw failure('cancelled');
        return text;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

module.exports = outboundRequest;
module.exports.OutboundRequestError = OutboundRequestError;