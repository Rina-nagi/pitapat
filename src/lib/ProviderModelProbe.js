const outboundRequest = require('./outbound-request');

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_MAX_MODELS = 500;
const PROBE_CODES = new Set(['timeout', 'cancelled', 'unreachable']);

function probeFailure(code, upstreamStatus) {
  return Object.assign(new Error('provider model probe failed'), {
    code, ...(upstreamStatus === undefined ? {} : { upstreamStatus }),
  });
}

function endpoint(baseUrl, api) {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) throw new TypeError('baseUrl is required');
  let parsed;
  try { parsed = new URL(baseUrl.trim()); } catch { throw new TypeError('baseUrl is invalid'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new TypeError('baseUrl must be an http(s) URL without credentials');
  }
  if (!['openai-completions', 'anthropic-messages'].includes(api)) {
    throw new TypeError('api is not supported');
  }
  return `${baseUrl.trim().replace(/\/+$/u, '')}${api === 'anthropic-messages' ? '/v1/models' : '/models'}`;
}

class ProviderModelProbe {
  constructor({
    fetchImpl, timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_BYTES, maxModels = DEFAULT_MAX_MODELS,
  } = {}) {
    if (fetchImpl !== undefined && typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.maxBytes = maxBytes;
    this.maxModels = maxModels;
  }

  async probe({ baseUrl, api, key }) {
    if (typeof key !== 'string' || !key) throw new TypeError('key is required');
    let reply;
    try {
      try {
        reply = await outboundRequest({
          fetch: this.fetch,
          url: endpoint(baseUrl, api),
          method: 'GET',
          redirect: 'manual',
          timeoutMs: this.timeoutMs,
          maxBytes: this.maxBytes,
          headers: api === 'anthropic-messages'
            ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
            : { Authorization: `Bearer ${key}` },
        });
      } catch (error) {
        throw probeFailure(PROBE_CODES.has(error.code) ? error.code : 'unreachable');
      }
      if (reply.status === 401 || reply.status === 403) throw probeFailure('invalid_key', reply.status);
      if (!reply.ok) throw probeFailure('model_list_unavailable', reply.status);
      let parsed;
      try {
        parsed = JSON.parse(await reply.text());
      } catch (error) {
        if (PROBE_CODES.has(error.code)) throw probeFailure(error.code);
        throw probeFailure('invalid_model_list', reply.status);
      }
      if (!Array.isArray(parsed?.data) || parsed.data.length > this.maxModels) {
        throw probeFailure('invalid_model_list', reply.status);
      }
      const models = [...new Set(parsed.data.map(item => item?.id)
        .filter(id => typeof id === 'string' && id.trim()).map(id => id.trim()))];
      if (models.length !== parsed.data.length) throw probeFailure('invalid_model_list', reply.status);
      return models;
    } finally {
      await reply?.close();
    }
  }
}

module.exports = ProviderModelProbe;
