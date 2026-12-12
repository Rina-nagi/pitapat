'use strict';

const { scrubSecrets } = require('./memory-vector-key');

const NAME_MAX = 32;
const NAME_PATTERN = new RegExp(`^[A-Za-z0-9_-]{1,${NAME_MAX}}$`);
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function nameKey(value) {
  return String(value).toLowerCase().replaceAll('_', '-');
}

function validateName(value, entries = [], exceptId = null) {
  if (typeof value !== 'string' || !NAME_PATTERN.test(value)) {
    return `名字只许字母、数字、_、-，长度 1～${NAME_MAX}。`;
  }
  const key = nameKey(value);
  if (key.startsWith('mousecrew')) return '名字不能以 mousecrew 开头。';
  if (key === 'kimi-cu') return '这个名字留给 Kimi Computer Use。';
  if (entries.some(entry => entry.id !== exceptId && nameKey(entry.name) === key)) {
    return '已经有同名的一项了。';
  }
  return null;
}

function checkedExternalUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  let parsed;
  try { parsed = new URL(value.trim()); } catch { return null; }
  if (parsed.username || parsed.password) return null;
  if (parsed.protocol === 'https:') return parsed.href;
  if (parsed.protocol !== 'http:') return null;
  const host = parsed.hostname.toLowerCase();
  const loopback = host === 'localhost' || host === '::1' || host === '[::1]'
    || (host.startsWith('127.') && host.split('.').length === 4
      && host.split('.').every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255));
  return loopback ? parsed.href : null;
}

function validateSecretMap(value, kind) {
  if (!isObject(value)) return `${kind === 'env' ? '环境变量' : '请求头'}必须是名字到字符串的对象。`;
  const pattern = kind === 'env' ? ENV_NAME_PATTERN : HEADER_NAME_PATTERN;
  for (const [name, item] of Object.entries(value)) {
    if (!pattern.test(name)) return `${kind === 'env' ? '环境变量' : '请求头'}名字不合法。`;
    if (typeof item !== 'string') return `${kind === 'env' ? '环境变量' : '请求头'} ${name} 的值必须是字符串。`;
    if (item.includes('\0')) return `${kind === 'env' ? '环境变量' : '请求头'} ${name} 的值不能包含空字符。`;
  }
  return null;
}

function validAuthorization(entry) {
  const value = entry.oauth;
  if (entry.type !== 'url' || !isObject(value) || value.url !== entry.url) return false;
  if (typeof value.revision !== 'string' || !value.revision) return false;
  if (!isObject(value.clientInformation) || typeof value.clientInformation.client_id !== 'string') return false;
  if (!isObject(value.server) || !checkedExternalUrl(value.server.url) || !isObject(value.server.metadata)) return false;
  if (value.invalid !== undefined && typeof value.invalid !== 'boolean') return false;
  if (value.expiresAt != null && (!Number.isFinite(value.expiresAt) || value.expiresAt < 0)) return false;
  if (value.tokens !== undefined) {
    if (!isObject(value.tokens) || typeof value.tokens.access_token !== 'string' || !value.tokens.access_token) return false;
    if (typeof value.tokens.token_type !== 'string' || value.tokens.token_type.toLowerCase() !== 'bearer') return false;
    if (value.tokens.refresh_token !== undefined && typeof value.tokens.refresh_token !== 'string') return false;
  }
  return true;
}

function allowedForWindow(entry, cfg) {
  return !!entry && !!cfg && cfg.transport === 'local' && entry.enabled
    && !!cfg.workspace && entry.workspaceIds.includes(cfg.workspace);
}

function secretValues(entry) {
  const values = [];
  for (const map of [entry?.env, entry?.headers]) {
    if (!isObject(map)) continue;
    for (const value of Object.values(map)) {
      if (typeof value === 'string' && value) values.push(value);
    }
  }
  for (const value of [entry?.oauth?.tokens?.access_token, entry?.oauth?.tokens?.refresh_token,
    entry?.oauth?.clientInformation?.client_secret, entry?.oauth?.clientInformation?.registration_access_token]) {
    if (typeof value === 'string' && value) values.push(value);
  }
  if (entry?.type === 'url' && typeof entry.url === 'string') {
    try {
      for (const value of new URL(entry.url).searchParams.values()) {
        if (value) values.push(value);
      }
    } catch { /* 校验失败的地址不会被使用 */ }
  }
  return [...new Set(values)];
}

function allSecrets(entries) {
  return [...new Set((entries || []).flatMap(secretValues))];
}

function publicEntry(entry, status = null) {
  const result = {
    id: entry.id,
    name: entry.name,
    enabled: entry.enabled,
    workspaceIds: [...entry.workspaceIds],
    type: entry.type,
    status: status || { state: 'never', reason: null },
  };
  if (entry.type === 'command') {
    result.command = entry.command;
    result.args = [...entry.args];
    result.env = Object.entries(entry.env).map(([name, value]) => ({ name, filled: value.length > 0 }));
  } else {
    result.url = entry.url;
    result.headers = Object.entries(entry.headers).map(([name, value]) => ({ name, filled: value.length > 0 }));
  }
  return scrubSecrets(result, secretValues(entry));
}

function publicEntries(entries, statusFor) {
  const list = entries.map(entry => publicEntry(entry, statusFor?.(entry.id, entry)));
  return scrubSecrets(list, allSecrets(entries));
}

module.exports = {
  NAME_MAX, NAME_PATTERN, ENV_NAME_PATTERN, HEADER_NAME_PATTERN,
  isObject, nameKey, validateName, checkedExternalUrl, validateSecretMap,
  validAuthorization, allowedForWindow, secretValues, allSecrets, publicEntry, publicEntries,
};