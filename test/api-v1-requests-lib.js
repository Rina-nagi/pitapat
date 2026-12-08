'use strict';

// v1 请求样子：名单上的口子在根测试里收到过哪些查询参数名、被收下的 JSON 正文的字段名和类型（不存值）、哪些出错状态码。
// 进版本的文件长这样：{ "<口子 key>": { query: [名字...], body: 形状树或 null, errors: [状态码...] } }，key 照回包锁的 recordKey。
// 默认只往里加；全量里录到文件里没有的就红（文件过期，跑 npm run api-v1-lock）。
const shapes = require('./api-v1-shapes-lib.js');

function queryNames(url) {
  const text = String(url || '');
  const index = text.indexOf('?');
  if (index === -1) return [];
  return [...new Set(new URLSearchParams(text.slice(index + 1)).keys())].sort();
}

function bodyShape(body) {
  if (Array.isArray(body)) return shapes.rawShape(body);
  if (!body || typeof body !== 'object' || Buffer.isBuffer(body) || !Object.keys(body).length) return undefined;
  return shapes.rawShape(body);
}

// 一次请求收尾时要录的那一条：收下了录正文样子，被拒了录出错状态码；两样都没有就不录。
// 被拒那次的正文不录：拿错的值试一下回 400，不说明这个类型能发。
function outcome(key, body, status) {
  const record = { kind: 'request', k: key };
  const shape = status >= 400 ? undefined : bodyShape(body);
  if (shape) record.b = shape;
  if (status >= 400) record.s = status;
  return record.b || record.s ? record : null;
}

function emptyEntry() {
  return { query: [], body: null, errors: [] };
}

function addRecord(entry, record) {
  if (record.q) entry.query = [...new Set([...entry.query, ...record.q])].sort();
  if (record.b) entry.body = shapes.mergeShape(entry.body, record.b);
  if (record.s) entry.errors = [...new Set([...entry.errors, record.s])].sort((x, y) => x - y);
}

// 回包锁只按能成功读的读法分 key；请求这半另记 by-query 口子哪种读法参数都没带的那一种（recordKey 记成 ?other），它只会回出错码。
function requestKeys(rows) {
  return rows.flatMap(row => [
    ...shapes.expectedKeys([row]),
    ...(row.flags.includes('by-query') ? [`${row.method} ${row.path}?other`] : []),
  ]);
}

function collect(records, rows) {
  const expected = new Set(requestKeys(rows));
  const out = {};
  for (const record of records) {
    if (!record || record.kind !== 'request' || !expected.has(record.k)) continue;
    addRecord(out[record.k] || (out[record.k] = emptyEntry()), record);
  }
  return sortKeys(out);
}

function sortShape(node) {
  if (!node) return node;
  const out = { t: node.t };
  if (node.f) out.f = Object.fromEntries(Object.keys(node.f).sort().map(key => [key, sortShape(node.f[key])]));
  if (node.i) out.i = sortShape(node.i);
  return out;
}

function sortKeys(map) {
  const out = {};
  for (const key of Object.keys(map).sort()) out[key] = { ...map[key], body: sortShape(map[key].body) };
  return out;
}

function union(existing, fresh) {
  const out = JSON.parse(JSON.stringify(existing || {}));
  for (const [key, entry] of Object.entries(fresh)) {
    const target = out[key] || (out[key] = emptyEntry());
    addRecord(target, { q: entry.query, b: entry.body });
    for (const status of entry.errors) addRecord(target, { s: status });
  }
  return sortKeys(out);
}

// 每个口子的每个出错码是哪几份测试录到的：只给报红那句认来源，不进文件。
function errorSources(records, rows) {
  const expected = new Set(requestKeys(rows));
  const out = {};
  for (const record of records) {
    if (!record || record.kind !== 'request' || !record.s || !record.f || !expected.has(record.k)) continue;
    const byStatus = out[record.k] || (out[record.k] = {});
    (byStatus[record.s] || (byStatus[record.s] = new Set())).add(record.f);
  }
  return out;
}

function withSources(status, byStatus) {
  const files = byStatus && byStatus[status];
  return files && files.size ? `${status}（录到它的：${[...files].sort().join('、')}）` : String(status);
}

// 这回录到、文件里没有的，一条一行；空数组 = 文件没过期。
function staleLines(file, fresh, sources = {}) {
  const lines = [];
  for (const [key, entry] of Object.entries(fresh)) {
    const kept = file[key];
    if (!kept) { lines.push(`✖ ${key}: 请求样子文件里没有这个口子`); continue; }
    const query = entry.query.filter(name => !kept.query.includes(name));
    if (query.length) lines.push(`✖ ${key}: 查询参数 ${query.join(', ')} 文件里没有`);
    const errors = entry.errors.filter(status => !kept.errors.includes(status));
    if (errors.length) lines.push(`✖ ${key}: 出错状态码 ${errors.map(status => withSources(status, sources[key])).join(', ')} 文件里没有`);
    lines.push(...bodyLines(key, kept.body, entry.body));
  }
  return lines;
}

function bodyLines(key, kept, fresh) {
  if (!fresh) return [];
  if (!kept) return [`✖ ${key}: 正文样子文件里没有`];
  const result = shapes.compareShape(kept, fresh, false);
  return [
    ...result.red.map(item => `✖ ${key} 正文 ${item.path}: 文件里是 ${shapes.formatTypes(item.lock)}，这回录到 ${shapes.formatTypes(item.run)}`),
    ...result.added.map(path => `✖ ${key} 正文 ${path}: 文件里没有这个字段`),
  ];
}

function validEntry(entry) {
  return entry && typeof entry === 'object' && Array.isArray(entry.query) && Array.isArray(entry.errors)
    && (entry.body === null || (entry.body && Array.isArray(entry.body.t)));
}

// 文件文本 -> { value } 或 { error }。
function loadText(text) {
  if (text === null || text === undefined) return { error: 'missing' };
  let value;
  try { value = JSON.parse(text); } catch { return { error: 'parse' }; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: 'shape' };
  const bad = Object.keys(value).filter(key => !validEntry(value[key]));
  return bad.length ? { error: `坏的口子：${bad.join(', ')}` } : { value };
}

module.exports = { requestKeys, queryNames, outcome, collect, errorSources, union, staleLines, loadText };
