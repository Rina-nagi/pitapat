'use strict';

// 向量 / 重排两个口子的客户端。请求的限时、回包字节上限、收正文都在
// outbound-request 那一份里；这里只按状态码给失败码。⛔ 把服务商的原文带进回包
// 或日志——外面只拿到 code 和 upstreamStatus。

const outboundRequest = require('./outbound-request');

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

// 只认自己这一类失败：DOMException（AbortError 的 code 是 20）之类外面包进来的错误
// 不能靠 `error.code` 有没有值来分辨，否则读回包超时会被当成别的东西。
class MemoryVectorFailure extends Error {
  constructor(code, upstreamStatus) {
    super('memory vector request failed');
    this.code = code;
    if (upstreamStatus !== undefined) this.upstreamStatus = upstreamStatus;
  }
}

const failure = (code, upstreamStatus) => new MemoryVectorFailure(code, upstreamStatus);
const REQUEST_CODES = new Set(['timeout', 'cancelled', 'unreachable']);

const usableVector = (vector) => vector.length > 0
  && vector.every((value) => typeof value === 'number' && Number.isFinite(value))
  && vector.some((value) => value !== 0);

const endpoint = (baseUrl, suffix) => `${baseUrl.trim().replace(/\/+$/u, '')}${suffix}`;

class MemoryVectorClient {
  constructor({ fetchImpl, timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = DEFAULT_MAX_BYTES } = {}) {
    if (fetchImpl !== undefined && typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.maxBytes = maxBytes;
  }

  async _json(url, body, apiKey, { signal, timeoutMs = this.timeoutMs } = {}) {
    let reply;
    try {
      try {
        reply = await outboundRequest({
          fetch: this.fetch,
          url,
          method: 'POST',
          redirect: 'manual',
          timeoutMs,
          maxBytes: this.maxBytes,
          signal,
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      } catch (error) {
        if (REQUEST_CODES.has(error.code)) throw failure(error.code);
        throw failure('unreachable');
      }
      if (reply.status === 401 || reply.status === 403) throw failure('unauthorized', reply.status);
      if (!reply.ok) throw failure('bad_response', reply.status);
      try {
        return JSON.parse(await reply.text());
      } catch (error) {
        if (REQUEST_CODES.has(error.code)) throw failure(error.code);
        if (error.code === 'too_large') throw failure('bad_response', error.status);
        throw failure('bad_response');
      }
    } finally {
      await reply?.close();
    }
  }

  // POST <baseUrl>/embeddings → data[].embedding 一串数、data[].index 按顺序。
  async embed({ baseUrl, apiKey, model }, texts, options) {
    const payload = await this._json(endpoint(baseUrl, '/embeddings'), { model, input: texts }, apiKey, options);
    if (!Array.isArray(payload?.data) || payload.data.length !== texts.length) throw failure('bad_response');
    // 外形不对说不清是哪一条坏了，整批不认；外形对、单独一条的数坏了只把那一格回 null，
    // 叫的人只跳过它（全零归一化不了，也算坏）。
    return payload.data.map((item, position) => {
      if (!item || item.index !== position || !Array.isArray(item.embedding)) throw failure('bad_response');
      return usableVector(item.embedding) ? item.embedding : null;
    });
  }

  // POST <baseUrl>/rerank → results[].index / results[].relevance_score。
  async rerank({ baseUrl, apiKey, model }, query, documents, topN = documents.length, options) {
    const payload = await this._json(endpoint(baseUrl, '/rerank'),
      { model, query, documents, top_n: topN }, apiKey, options);
    if (!Array.isArray(payload?.results) || payload.results.length === 0) throw failure('bad_response');
    return payload.results.map((item) => {
      if (!item || !Number.isInteger(item.index) || typeof item.relevance_score !== 'number'
          || !Number.isFinite(item.relevance_score)) throw failure('bad_response');
      return { index: item.index, score: item.relevance_score };
    });
  }
}

module.exports = MemoryVectorClient;
module.exports.MemoryVectorFailure = MemoryVectorFailure;