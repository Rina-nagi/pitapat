'use strict';

const outboundRequest = require('./outbound-request');

const BASE_URL = 'http://127.0.0.1:3425/v1';
const OWN_BASE_URLS = [BASE_URL, 'http://localhost:3425/v1'];
const PROVIDER_NAME = 'magpie';
const ENTRY_MARKER = 'mousecrewMagpie';
const PLACEHOLDER_KEY = 'local-magpie';
const IDENTIFY_TIMEOUT_MS = 1_000;
const IDENTIFY_MAX_BYTES = 64 * 1_024;
const MODELS_TIMEOUT_MS = 3_000;
const MODELS_MAX_BYTES = 1_024 * 1_024;
const MAX_MODELS = 500;
const LABEL_SEPARATOR = ' · ';

function unusable(step, reason, extra = {}) {
  return Object.assign(new Error(`local magpie ${step} failed: ${reason}`),
    { code: 'magpie_unavailable', step, reason }, extra);
}

function withoutTrailingSlash(value) {
  return typeof value === 'string' ? value.replace(/\/+$/u, '') : null;
}

function isMarkedMagpie(provider) {
  const marker = provider?.[ENTRY_MARKER];
  return provider?.mousecrewManaged === true && Boolean(marker) && typeof marker === 'object' && !Array.isArray(marker);
}

function isOwnAddress(provider) {
  return provider?.mousecrewManaged === true && OWN_BASE_URLS.includes(withoutTrailingSlash(provider.baseUrl));
}

function supplierOf(id) {
  return typeof id === 'string' && id.includes('/') ? id.split('/')[0] : null;
}

function supplierNames(rows) {
  const names = new Map();
  for (const row of rows) {
    if (typeof row.magpie_label !== 'string') continue;
    const supplier = supplierOf(row.id);
    const cut = row.magpie_label.lastIndexOf(LABEL_SEPARATOR);
    if (!supplier || names.has(supplier) || cut < 0) continue;
    const name = row.magpie_label.slice(cut + LABEL_SEPARATOR.length).trim();
    if (name) names.set(supplier, name);
  }
  return names;
}

function seesImages(modalities) {
  return Array.isArray(modalities?.input) && modalities.input.includes('image');
}

function modelEntry(item, seen) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) throw unusable('models', 'shape');
  const id = item.id;
  if (typeof id !== 'string' || !id.trim() || id.trim().length > 200 || seen.has(id)) {
    throw unusable('models', 'shape');
  }
  seen.add(id);
  if (typeof item.display_name !== 'string' || !item.display_name.trim()) throw unusable('models', 'shape');
  if (!Number.isInteger(item.context_window) || item.context_window < 1) throw unusable('models', 'shape');
  return { id, name: item.display_name, contextWindow: item.context_window,
    ...(item.reasoning === true ? { reasoning: true } : {}),
    ...(seesImages(item.modalities) ? { input: ['text', 'image'] } : {}) };
}

async function fetchJson({ url, timeoutMs, maxBytes, fetch }, step) {
  let response;
  try {
    response = await outboundRequest({ url, timeoutMs, maxBytes, fetch, redirect: 'error' });
  } catch (error) {
    throw unusable(step, error.code || 'unreachable');
  }
  let text;
  try {
    text = await response.text();
  } catch (error) {
    throw unusable(step, error.code || 'broken_body');
  }
  if (!response.ok) throw unusable(step, `http_${response.status}`);
  try {
    return JSON.parse(text);
  } catch {
    throw unusable(step, 'not_json');
  }
}

class LocalMagpie {
  constructor({ baseUrl = BASE_URL, fetch: fetchImpl } = {}) {
    const parsed = new URL(baseUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new TypeError('magpie baseUrl must be http(s)');
    this.baseUrl = withoutTrailingSlash(baseUrl);
    this.origin = parsed.origin;
    this.fetch = fetchImpl;
  }

  async identify() {
    const payload = await fetchJson({
      url: `${this.origin}/`, timeoutMs: IDENTIFY_TIMEOUT_MS, maxBytes: IDENTIFY_MAX_BYTES, fetch: this.fetch,
    }, 'identify');
    if (!payload || payload.name !== PROVIDER_NAME) throw unusable('identify', 'not_magpie');
    return true;
  }

  async pull() {
    await this.identify();
    const payload = await fetchJson({
      url: `${this.baseUrl}/models`, timeoutMs: MODELS_TIMEOUT_MS, maxBytes: MODELS_MAX_BYTES, fetch: this.fetch,
    }, 'models');
    const rows = payload?.data;
    if (!Array.isArray(rows)) throw unusable('models', 'shape');
    if (rows.length > MAX_MODELS) throw unusable('models', 'too_many', { count: rows.length });
    const seen = new Set();
    const models = rows.map(row => modelEntry(row, seen));
    return { baseUrl: this.baseUrl, models, suppliers: supplierNames(rows) };
  }
}

function failureLine(error) {
  const step = error?.step === 'models' ? '清单拉不到' : '认不出';
  const count = Number.isInteger(error?.count) ? `，${error.count} 个` : '';
  return `magpie：${step}（${error?.reason || error?.code || 'unknown'}${count}），这次照上次存的回`;
}

function supplierFields(id, suppliers) {
  const supplier = supplierOf(id);
  return { supplier, supplierName: suppliers instanceof Map ? suppliers.get(supplier) ?? null : null };
}

module.exports = LocalMagpie;
module.exports.PROVIDER_NAME = PROVIDER_NAME;
module.exports.PLACEHOLDER_KEY = PLACEHOLDER_KEY;
module.exports.ENTRY_MARKER = ENTRY_MARKER;
module.exports.isMarkedMagpie = isMarkedMagpie;
module.exports.isOwnAddress = isOwnAddress;
module.exports.supplierFields = supplierFields;
module.exports.failureLine = failureLine;