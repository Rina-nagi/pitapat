// v1 回包样子：把一次回包折成「字段名 + 类型」的形状树，合并、和锁比、给锁写样子。
// 只有字段名和类型，不存值。形状节点：{ t: [类型...], f: { 字段: 节点 }, i: 节点(数组元素) }。
// 名单 flags 决定怎么认：keyed 把一层键折成 *，id-any=路径 固定「数字或字符串」，
// strip=路径 不录，by-query 按读法分 key（见 recordKey / expectedKeys），
// paged=字段 带 limit/cursor 时另记一份 ?limit，座位在 字段[] 里。
'use strict';

const { pagedField } = require('../src/lib/api-v1.js');

const ID_ANY_TYPES = ['number', 'string'];
// 锁里类型数组允许出现的记号（录制只会产出这些）；别的（null、数字、未知串）都算坏锁。
const KNOWN_TYPES = new Set(['object', 'array', 'string', 'number', 'boolean', 'null', 'buffer', 'undefined']);

function rawShape(value, depth = 0) {
  if (depth > 12) return { t: ['object'] };
  if (value === null) return { t: ['null'] };
  if (Buffer.isBuffer(value)) return { t: ['buffer'] };
  if (value instanceof Date) return { t: ['string'] };
  if (Array.isArray(value)) return arrayShape(value, depth);
  if (typeof value === 'object') return objectShape(value, depth);
  return { t: [typeof value] };
}

function arrayShape(items, depth) {
  const node = { t: ['array'] };
  let element = null;
  for (const item of items) {
    const shape = rawShape(item, depth + 1);
    element = element ? mergeShape(element, shape) : shape;
  }
  if (element) node.i = element;
  return node;
}

function objectShape(value, depth) {
  const node = { t: ['object'], f: {} };
  for (const key of Object.keys(value)) {
    if (value[key] === undefined) continue;
    node.f[key] = rawShape(value[key], depth + 1);
  }
  return node;
}

function mergeShape(a, b) {
  if (!a) return b;
  if (!b) return a;
  const node = { t: [...new Set([...(a.t || []), ...(b.t || [])])].sort() };
  const keys = new Set([...Object.keys(a.f || {}), ...Object.keys(b.f || {})]);
  if (keys.size) {
    node.f = {};
    for (const key of keys) node.f[key] = mergeShape((a.f || {})[key], (b.f || {})[key]);
  }
  if (a.i || b.i) node.i = mergeShape(a.i, b.i);
  return node;
}

function splitPath(path) {
  return path.split('.').flatMap(segment => segment.endsWith('[]')
    ? [segment.slice(0, -2), '[]'] : [segment]);
}

function removePath(node, segments) {
  if (!segments.length) return;
  if (segments.length === 1) { if (node.f) delete node.f[segments[0]]; return; }
  const [head, ...rest] = segments;
  if (head === '[]') { if (node.i) removePath(node.i, rest); return; }
  if (node.f && node.f[head]) removePath(node.f[head], rest);
}

function forceTypes(node, segments, types) {
  if (!segments.length) {
    // id-any 只把允许集合里的类型视作等价（数字/字符串互认）；录到集合外的类型（boolean/null 等）原样留下，交给比对报多出来的类型。
    const current = node.t || [];
    if (current.length && current.every(type => types.includes(type))) node.t = [...types];
    return;
  }
  const [head, ...rest] = segments;
  if (head === '[]') { if (node.i) forceTypes(node.i, rest, types); return; }
  if (node.f && node.f[head]) forceTypes(node.f[head], rest, types);
}

function flagPaths(flags, name) {
  const tag = flags.find(flag => flag.startsWith(`${name}=`));
  return tag ? tag.slice(name.length + 1).split(',') : [];
}

// 名单 flags 落到形状树上：strip / id-any 落到「每个座位」上（keyed 表逐个值，否则根），再折键。
function applyFlags(node, flags, paged = null) {
  if (!node || !Array.isArray(node.t) || !node.t.includes('object') || !node.f) return node;
  const strips = flagPaths(flags, 'strip').map(splitPath);
  const idAnys = flagPaths(flags, 'id-any').map(splitPath);
  const seats = paged ? [node.f[paged]?.i].filter(Boolean) : flags.includes('keyed') ? Object.values(node.f) : [node];
  for (const seat of seats) {
    for (const path of strips) removePath(seat, path);
    for (const path of idAnys) forceTypes(seat, path, ID_ANY_TYPES);
  }
  if (!paged && flags.includes('keyed')) foldKeyed(node);
  return node;
}

function foldKeyed(node) {
  let star = null;
  for (const value of Object.values(node.f)) star = star ? mergeShape(star, value) : value;
  node.f = star ? { '*': star } : {};
  if (!Object.keys(node.f).length) delete node.f;
}

function formatTypes(types) {
  return (types || []).join('/');
}

// 比形状：多出来的类型红；只在全量时判「锁里有、这回没录到」的字段/数组元素。
function compareShape(lock, run, full, path = '$', out = { red: [], added: [], unseen: [] }) {
  const lockTypes = lock.t || [], runTypes = run.t || [];
  const extra = runTypes.filter(type => !lockTypes.includes(type));
  if (extra.length) out.red.push({ kind: 'extra-type', path, lock: lockTypes, run: runTypes });
  const missing = lockTypes.filter(type => !runTypes.includes(type));
  if (missing.length) out.unseen.push({ path, lock: lockTypes, run: runTypes });
  for (const key of Object.keys(lock.f || {})) {
    const next = run.f && run.f[key];
    if (!next) {
      if (full && runTypes.includes('object')) out.red.push({ kind: 'missing-field', path: `${path}.${key}` });
      continue;
    }
    compareShape(lock.f[key], next, full, `${path}.${key}`, out);
  }
  for (const key of Object.keys(run.f || {})) if (!lock.f || !lock.f[key]) out.added.push(`${path}.${key}`);
  if (lock.i) {
    if (!run.i) { if (full) out.red.push({ kind: 'missing-array-element', path: `${path}[]` }); }
    else compareShape(lock.i, run.i, full, `${path}[]`, out);
  }
  return out;
}

// ---- 口子的 key：名单哪一行（by-query 按读法分） ----

function recordKey(row, search) {
  const base = `${row.method} ${row.path}`;
  if (pagedField(row, search)) return `${base}?limit`;
  if (!row.flags.includes('by-query')) return base;
  const params = new URLSearchParams(search || '');
  const variant = (params.has('limit') || params.has('cursor')) ? 'limit'
    : (params.has('ids') || params.has('open') || params.has('thread')) ? 'ids' : 'other';
  return `${base}?${variant}`;
}

function expectedKeys(rows) {
  const keys = [];
  for (const row of rows) {
    if (row.flags.includes('by-query')) {
      keys.push(`${row.method} ${row.path}?limit`, `${row.method} ${row.path}?ids`);
    } else if (row.flags.some(flag => flag.startsWith('paged='))) {
      keys.push(`${row.method} ${row.path}`, `${row.method} ${row.path}?limit`);
    } else {
      keys.push(`${row.method} ${row.path}`);
    }
  }
  return keys;
}

// 只留名单里的口子：测试自挂的假后台、伪造名单行录到的 key 不在 expectedKeys 里，录样子时一律不算。
// 另：home-data-mousecrew.test.js 用假 home 验代理透传，未处理的路由一律回 { path, original, owner }
// 这个占位（不是真处理函数的回包形状）；按形状丢掉它，避免把假字段锁进 projects / asks / maps 等真口子。
function filterRecords(records, rows) {
  const expectedSet = new Set(expectedKeys(rows));
  return records.filter(record => record && record.k && expectedSet.has(record.k) && !isFakePassThrough(record));
}

function isFakePassThrough(record) {
  const shape = record.shape;
  if (!shape || !Array.isArray(shape.t) || !shape.t.includes('object') || !shape.f) return false;
  const keys = Object.keys(shape.f);
  if (keys.length !== 3) return false;
  const { path: p, original: o, owner: w } = shape.f;
  return p && p.t && p.t.length === 1 && p.t[0] === 'string'
    && o && o.t && o.t.length === 1 && o.t[0] === 'array'
    && w && w.t && w.t.length === 1 && w.t[0] === 'string';
}

// ---- 合并录到的记录：每个口子一份（json 合形状，别的合状态码/内容类型），另记哪些测试录到过 ----

function mergeRecords(records) {
  const map = new Map();
  for (const record of records) {
    if (!record || !record.k) continue;
    let entry = map.get(record.k);
    if (!entry) {
      entry = { kind: record.kind, shape: null, statuses: new Set(), contentTypes: new Set(), tests: new Set() };
      map.set(record.k, entry);
    }
    if (record.f) entry.tests.add(record.f);
    if (record.kind === 'json') entry.shape = mergeShape(entry.shape, record.shape);
    else {
      if (record.status !== undefined) entry.statuses.add(record.status);
      if (record.contentType !== undefined) entry.contentTypes.add(record.contentType);
    }
  }
  return map;
}

function entryToLock(entry) {
  if (entry.kind === 'json') return { kind: 'json', shape: entry.shape };
  // 流只记内容类型，不记状态码。
  if (entry.kind === 'stream') return { kind: 'stream', contentType: [...entry.contentTypes].map(String).sort() };
  return {
    kind: entry.kind,
    status: [...entry.statuses].sort((x, y) => x - y),
    contentType: [...entry.contentTypes].map(String).sort(),
  };
}

// ---- 和锁比，产出人看的行（红 / 锁该加 / 没守住） ----

function describeRed(key, item) {
  if (item.kind === 'missing-field') return `✖ ${key} ${item.path}: 锁里有这个字段，这回没录到`;
  if (item.kind === 'missing-array-element') return `✖ ${key} ${item.path}: 锁里有这层数组元素，这回没录到`;
  return `✖ ${key} ${item.path}: 锁里是 ${formatTypes(item.lock)}，这回录到 ${formatTypes(item.run)}`;
}

function compareEntry(key, lock, run, full) {
  const out = { red: [], added: [], unseen: [] };
  if (lock.kind !== run.kind) {
    out.red.push(`✖ ${key} $: 锁里是 ${lock.kind} 回包，这回录到 ${run.kind}`);
    return out;
  }
  if (lock.kind === 'json') {
    const result = compareShape(lock.shape, run.shape, full);
    for (const item of result.red) out.red.push(describeRed(key, item));
    out.added.push(...result.added);
    out.unseen.push(...result.unseen);
    return out;
  }
  if (lock.kind !== 'stream') {
    const lockStatus = lock.status || [], runStatus = run.status || [];
    if (runStatus.some(status => !lockStatus.includes(status))) {
      out.red.push(`✖ ${key} $: 锁里状态码 ${formatTypes(lockStatus.map(String))}，这回录到 ${formatTypes(runStatus.map(String))}`);
    }
  }
  const lockType = (lock.contentType || []).map(String), runType = (run.contentType || []).map(String);
  if (runType.some(type => !lockType.includes(type))) {
    out.red.push(`✖ ${key} $: 锁里内容类型 ${formatTypes(lockType)}，这回录到 ${formatTypes(runType)}`);
  }
  return out;
}

// 汇总一趟全量（或一部分）的比对：红行、锁该加、没守住的名单。
function buildReport(records, rows, lock, full) {
  const runMap = mergeRecords(filterRecords(records, rows));
  const expected = expectedKeys(rows);
  const expectedSet = new Set(expected);
  const red = [], added = [], newKeys = [];
  for (const key of Object.keys(lock)) {
    if (!expectedSet.has(key)) { if (full) red.push(`✖ ${key} $: 锁里有，名单里没有`); continue; }
    const runEntry = runMap.get(key);
    if (!runEntry) {
      if (full) red.push(`✖ ${key} $: 锁里有这个口子，这回一次都没录到`);
      continue;
    }
    const result = compareEntry(key, lock[key], entryToLock(runEntry), full);
    red.push(...result.red);
    if (result.added.length) added.push(`${key}: ${result.added.join(', ')}`);
  }
  for (const key of runMap.keys()) if (!(key in lock)) newKeys.push(key);
  const guard = full ? guardReport(expected, runMap) : null;
  return { red, added, newKeys, guard, runMap, expected };
}

function guardReport(expected, runMap) {
  const zero = [], one = [];
  for (const key of expected) {
    const entry = runMap.get(key);
    const count = entry ? entry.tests.size : 0;
    if (count === 0) zero.push(key);
    else if (count === 1) one.push(key);
  }
  return { zero, one };
}

// ---- 写锁：默认只加，获准替换的口子照新记录，并报删了哪几条 ----

function removalAllowed(key, allowRemove) {
  return allowRemove === true || (Array.isArray(allowRemove) && allowRemove.includes(key.split('?')[0]));
}

function generateLock(records, rows, existing, allowRemove) {
  const fresh = {};
  for (const [key, entry] of mergeRecords(filterRecords(records, rows))) fresh[key] = entryToLock(entry);
  const merged = JSON.parse(JSON.stringify(existing || {}));
  const keys = new Set([...Object.keys(merged), ...Object.keys(fresh)]);
  if (Array.isArray(allowRemove)) {
    const known = new Set([...keys].map(key => key.split('?')[0]));
    for (const route of allowRemove) {
      if (!known.has(route)) throw new Error(`${route}：锁里和这一轮都没有，不写锁`);
    }
  }
  for (const key of keys) {
    if (removalAllowed(key, allowRemove)) {
      if (key in fresh) merged[key] = fresh[key];
      else delete merged[key];
    } else if (key in fresh) merged[key] = key in merged ? unionEntry(merged[key], fresh[key]) : fresh[key];
  }
  return allowRemoveLock(merged, existing || {});
}

function unionEntry(old, next) {
  if (old.kind === 'json' && next.kind === 'json') return { kind: 'json', shape: mergeShape(old.shape, next.shape) };
  if (old.kind === next.kind && next.kind === 'stream') return { kind: 'stream', contentType: unionList(old.contentType, next.contentType) };
  if (old.kind === next.kind) return { kind: next.kind, status: unionNums(old.status, next.status), contentType: unionList(old.contentType, next.contentType) };
  // 默认只往里加：回包类型变了不覆盖旧锁，留给全量比对报红；真要换得带 --allow-remove。
  return old;
}

function unionNums(a, b) {
  return [...new Set([...(a || []), ...(b || [])])].sort((x, y) => x - y);
}

function unionList(a, b) {
  return [...new Set([...(a || []).map(String), ...(b || []).map(String)])].sort();
}

function allowRemoveLock(fresh, existing) {
  const removedFields = [], removedKeys = [];
  for (const key of Object.keys(existing)) {
    if (!(key in fresh)) { removedKeys.push(key); continue; }
    if (existing[key].kind !== 'json' || fresh[key].kind !== 'json') continue;
    const result = compareShape(existing[key].shape, fresh[key].shape, true);
    for (const item of result.red) if (item.kind === 'missing-field' || item.kind === 'missing-array-element') {
      removedFields.push(`${key} ${item.path}`);
    }
  }
  return { lock: fresh, addedKeys: Object.keys(fresh).filter(key => !(key in existing)), removedFields, removedKeys };
}

// 锁文本 -> { value } 或 { error }。读不出、格式坏（不是以口子为键的对象）都算坏。
function loadLockText(text) {
  if (text === null || text === undefined) return { error: 'missing' };
  let value;
  try { value = JSON.parse(text); } catch { return { error: 'parse' }; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: 'shape' };
  const problems = [];
  for (const key of Object.keys(value)) {
    const problem = lockEntryProblem(value[key]);
    if (problem) problems.push(`${key}: ${problem}`);
  }
  return { value, problems };
}

// 单个锁项的结构校验：json 要有 shape（形状树每个节点都得有非空类型数组），流只认 contentType，binary/empty 要 status + contentType。
function lockEntryProblem(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return '不是对象';
  if (typeof entry.kind !== 'string') return '缺 kind';
  if (entry.kind === 'json') {
    const problem = shapeProblem(entry.shape);
    return problem ? `shape 坏：${problem}` : null;
  }
  if (entry.kind === 'stream') return validTypeList(entry.contentType) ? null : 'stream 缺 contentType';
  if (entry.kind === 'binary' || entry.kind === 'empty') {
    if (!Array.isArray(entry.status) || !entry.status.length || !entry.status.every(code => typeof code === 'number')) return `${entry.kind} 缺 status`;
    return validTypeList(entry.contentType) ? null : `${entry.kind} 缺 contentType`;
  }
  return `未知 kind：${entry.kind}`;
}

function shapeProblem(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return '节点不是对象';
  if (!Array.isArray(node.t) || !node.t.length) return '缺类型数组 t';
  const badType = node.t.findIndex(token => typeof token !== 'string' || !KNOWN_TYPES.has(token));
  if (badType >= 0) return `类型数组 t 第 ${badType} 个非法：${JSON.stringify(node.t[badType])}`;
  if (node.f !== undefined) {
    if (!node.f || typeof node.f !== 'object' || Array.isArray(node.f)) return 'f 不是对象';
    for (const key of Object.keys(node.f)) {
      const problem = shapeProblem(node.f[key]);
      if (problem) return `字段 ${key}：${problem}`;
    }
  }
  if (node.i !== undefined) {
    const problem = shapeProblem(node.i);
    if (problem) return `数组元素：${problem}`;
  }
  return null;
}

function validTypeList(list) {
  return Array.isArray(list) && list.length > 0 && list.every(item => typeof item === 'string' && item.length > 0);
}

// 把 buildReport 的结果拍成人看的行：红行原样，锁该加 / 新口子 / 没守住单独列。
function formatReport(report) {
  const lines = [...report.red];
  if (report.added.length) lines.push(`锁该加：\n  ${report.added.join('\n  ')}`);
  for (const key of report.newKeys) lines.push(`新口子（锁该加）：${key}`);
  if (report.guard) {
    lines.push('没守住：');
    lines.push(`  一份测试都没录到的口子：${report.guard.zero.join(', ') || '无'}`);
    lines.push(`  只有一份测试录到的口子：${report.guard.one.join(', ') || '无'}`);
  }
  return { lines, redCount: report.red.length };
}

module.exports = {
  ID_ANY_TYPES, rawShape, mergeShape, splitPath, removePath, forceTypes, applyFlags,
  foldKeyed, formatTypes, compareShape, recordKey, expectedKeys, filterRecords, isFakePassThrough, mergeRecords, entryToLock,
  describeRed, compareEntry, buildReport, guardReport, removalAllowed, generateLock, loadLockText, formatReport,
};
