'use strict';

const ExternalMcpClient = require('./ExternalMcpClient');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { SSEClientTransport } = require('@modelcontextprotocol/sdk/client/sse.js');
const { createFetchWithInit } = require('@modelcontextprotocol/sdk/shared/transport.js');

function transportFor(url, headers, legacy, authorization, noticeUnauthorized) {
  const currentHeaders = () => {
    const bearer = authorization?.();
    if (!bearer) return headers;
    const current = new Headers(headers);
    current.set('Authorization', `Bearer ${bearer}`);
    return current;
  };
  const request = createFetchWithInit();
  const observe = async (url, init) => {
    const response = await request(url, init);
    if (response.status === 401) await noticeUnauthorized?.(response);
    return response;
  };
  const options = { get headers() { return currentHeaders(); }, redirect: 'manual' };
  if (legacy) {
    return new SSEClientTransport(url, {
      requestInit: options, fetch: observe,
      eventSourceInit: { get headers() { return currentHeaders(); } },
    });
  }
  return new StreamableHTTPClientTransport(url, { requestInit: options, fetch: observe });
}

async function connectExternalUrl({ url, headers = {}, authorization, signal, noticeUnauthorized } = {}) {
  const endpoint = new URL(url);
  const errors = [];
  for (const legacy of [false, true]) {
    if (signal?.aborted) throw abortError(signal);
    const transport = transportFor(endpoint, headers, legacy, authorization, noticeUnauthorized);
    const client = new ExternalMcpClient();
    const abort = () => { transport.close().catch(() => { /* 连接正在收 */ }); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      await client.connect(transport);
      return { client, transport };
    } catch (error) {
      errors.push(error);
      try { await client.close(); } catch { /* 已经断开了 */ }
      if (error.code === 401) throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }
  throw errors[errors.length - 1] || errors[0];
}

function abortError(signal) {
  const error = new Error('external MCP connection aborted');
  error.code = 'ABORT_ERR';
  error.cause = signal?.reason;
  return error;
}

module.exports = connectExternalUrl;
module.exports.transportFor = transportFor;
module.exports.abortError = abortError;