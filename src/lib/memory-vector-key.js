'use strict';

// 向量 / 重排那把 key 的私有文件：`dirname(tokenFile)/memory-vector-key.json`。
// 读写照 device-keys.js 的做法（Windows 走 ACL、POSIX 0700/0600 + fsync + 原子换），
// 读不过就当没配——⛔ 权限松了也照用。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const getWindowsPrivateFiles = require('../../kit/core/private-file/getWindowsPrivateFiles');
const syncFile = require('../../kit/core/private-file/syncFile');
const syncDirectory = require('../../kit/core/private-file/syncDirectory');

const DEFAULTS = Object.freeze({
  baseUrl: 'https://api.siliconflow.cn/v1',
  embedModel: 'BAAI/bge-m3',
  rerankModel: 'BAAI/bge-reranker-v2-m3',
});
const UNSAFE = 'key_file_unsafe';

function keyFileFor(tokenFile) {
  return path.join(path.dirname(path.resolve(tokenFile)), 'memory-vector-key.json');
}

// baseUrl 只许 https:，或者 http: 且主机是本机；带用户名密码的一律不要。
function checkedBaseUrl(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim().replace(/\/+$/, '');
  let parsed;
  try { parsed = new URL(raw); } catch { return null; }
  if (parsed.username || parsed.password) return null;
  if (parsed.protocol === 'http:' && !['127.0.0.1', 'localhost'].includes(parsed.hostname)) return null;
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  return raw;
}

// 回给界面的东西整棵洗一遍：key 可能被写进 baseUrl / 模型名 / 报错文本里，
// 只要它出现就当 ***，⛔ 只洗某一路的字段。
function scrubSecrets(value, secrets) {
  const list = (Array.isArray(secrets) ? secrets : [secrets])
    .filter((secret) => typeof secret === 'string' && secret.length > 0);
  const clean = (text) => list.reduce((acc, secret) => acc.split(secret).join('***'), text);
  const walk = (node) => {
    if (typeof node === 'string') return clean(node);
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const out = {};
      for (const [field, item] of Object.entries(node)) out[clean(field)] = walk(item);
      return out;
    }
    return node;
  };
  return walk(value);
}

const modelName = (value) => (typeof value === 'string' && value.trim() && value.trim().length <= 200 ? value.trim() : null);

class MemoryVectorKeyFile {
  constructor({ file, privateFiles }) {
    this.file = file;
    this.privateFiles = privateFiles;
  }

  read() {
    let stat;
    try { stat = fs.statSync(this.file); }
    catch (error) {
      return error.code === 'ENOENT' ? { key: null, error: null } : { key: null, error: UNSAFE };
    }
    try {
      if (process.platform === 'win32') {
        if (!stat.isFile()) throw new Error();
        (this.privateFiles || getWindowsPrivateFiles()).assert(this.file);
      } else if (!stat.isFile() || (stat.mode & 0o077)) throw new Error();
      const value = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const baseUrl = checkedBaseUrl(value?.baseUrl);
      if (value?.version !== 1 || !baseUrl
          || typeof value.apiKey !== 'string' || !value.apiKey
          || !modelName(value.embedModel) || !modelName(value.rerankModel)
          || typeof value.savedAt !== 'string' || Number.isNaN(Date.parse(value.savedAt))) throw new Error();
      return {
        key: {
          baseUrl, apiKey: value.apiKey, embedModel: value.embedModel,
          rerankModel: value.rerankModel, savedAt: value.savedAt,
        },
        error: null,
      };
    } catch {
      return { key: null, error: UNSAFE };
    }
  }

  write(key) {
    const directory = path.dirname(this.file);
    if (process.platform === 'win32') (this.privateFiles || getWindowsPrivateFiles()).ensureDirectory(directory);
    else fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = path.join(directory, `.${path.basename(this.file)}.${crypto.randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temporary, JSON.stringify({ version: 1, ...key }) + '\n', { mode: 0o600, flag: 'wx' });
      syncFile(temporary);
      fs.renameSync(temporary, this.file);
      if (process.platform === 'win32') (this.privateFiles || getWindowsPrivateFiles()).assert(this.file);
      syncDirectory(directory, process.platform);
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch { /* 没写成，临时文件可能也不在 */ }
      throw error;
    }
  }

  remove() {
    try { fs.unlinkSync(this.file); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

module.exports = MemoryVectorKeyFile;
module.exports.scrubSecrets = scrubSecrets;
module.exports.keyFileFor = keyFileFor;
module.exports.checkedBaseUrl = checkedBaseUrl;
module.exports.DEFAULTS = DEFAULTS;