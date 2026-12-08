'use strict';

const fs = require('node:fs');
const path = require('node:path');
const RecallSearch = require('../kit/core/recall/RecallSearch');

const MAX_SCOPE_FILES = 2000;
const MAX_SCOPE_BYTES = 500 * 1024 * 1024;
const BINARY_SAMPLE_BYTES = 8192;
const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules']);
const OUTPUT_LIMIT = 5999;
const BACKEND_TIMEOUT_MS = 10000;

function clipped(value, limit) {
  const list = Array.from(String(value));
  return list.length <= limit ? list.join('') : `${list.slice(0, limit - 1).join('')}…`;
}

function fail(message) {
  const prefix = 'mousecrew-recall：';
  process.stderr.write(`${prefix}${clipped(message, OUTPUT_LIMIT - Array.from(prefix).length)}\n`);
  process.exitCode = 2;
}

function argumentsFrom(argv) {
  const args = [...argv];
  let open = null;
  let before = null;
  let page = 0;
  let mine = false;
  let record = false;
  while (args[0] && args[0].startsWith('--')) {
    const option = args.shift();
    if (option === '--mine') mine = true;
    else if (option === '--record') record = true;
    else if (option === '--open') open = Number(args.shift());
    else if (option === '--before') before = String(args.shift() || '');
    else if (option === '--page') page = Number(args.shift());
    else throw new Error(`不认识这个选项：${option}`);
  }
  const term = String(args.shift() || '').trim();
  const paths = args;
  if (!term) {
    throw new Error('没有给要找的词。用法：mousecrew-recall [--mine | --record] [--open 编号 | --before 记号] <词> [文件或目录]…');
  }
  if (mine && record) throw new Error('--mine 和 --record 不能一起用');
  if (paths.some(value => value.startsWith('--'))) throw new Error('不认识这个选项');
  if (paths.length > 0 && (mine || record)) throw new Error('给了文件或目录时不能再用 --mine 或 --record');
  if (before !== null && (!/^[A-Za-z0-9_-]+$/.test(before) || open !== null || record || paths.length > 0)) {
    throw new Error('--before 后面要跟上一页给的记号，只能搜这个工作区的原话时用，不能和 --open、--record、文件或目录一起用');
  }
  if (open !== null && (!Number.isInteger(open) || open < 1)) {
    throw new Error('要打开的编号必须是从 1 开始的整数');
  }
  if (open === null && page !== 0) throw new Error('--page 必须和 --open 一起用');
  if (!Number.isInteger(page)) throw new Error('页码必须是整数');
  return { term, open, before, page, paths, mine, record };
}

function timestamp(value) {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function fileRecord(file, activeAt) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return null;
    return {
      path: file,
      label: path.basename(file),
      order: timestamp(activeAt) ?? stat.mtimeMs,
    };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`读取记录 ${file} 失败：${error.code || error.message}`);
  }
}

function recordFiles(raw) {
  let scope;
  try { scope = JSON.parse(raw); }
  catch { throw new Error('窗口给的记录范围不是有效 JSON'); }
  if (!Array.isArray(scope) || scope.length === 0) throw new Error('窗口没有给记录范围');
  const records = [];
  for (const source of scope) {
    if (!source || typeof source.directory !== 'string' || !path.isAbsolute(source.directory)) {
      throw new Error('窗口给的记录目录无效');
    }
    let entries;
    try {
      const stat = fs.statSync(source.directory);
      if (!stat.isDirectory()) throw new Error('不是目录');
      entries = Array.isArray(source.files)
        ? source.files
        : fs.readdirSync(source.directory)
          .filter(name => name.endsWith('.jsonl'))
          .map(name => ({ name, activeAt: source.active && source.active[name] }));
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error(`记录目录不存在：${source.directory}`);
      throw new Error(`读取记录目录 ${source.directory} 失败：${error.code || error.message}`);
    }
    for (const entry of entries) {
      if (!entry || typeof entry.name !== 'string' || path.basename(entry.name) !== entry.name
          || !entry.name.endsWith('.jsonl')) {
        throw new Error(`窗口给的记录文件名无效：${String(entry && entry.name)}`);
      }
      const record = fileRecord(path.join(source.directory, entry.name), entry.activeAt);
      if (record) records.push(record);
    }
  }
  const unique = new Map();
  for (const record of records) {
    const previous = unique.get(record.path);
    if (!previous || record.order > previous.order) unique.set(record.path, record);
  }
  return [...unique.values()].sort((left, right) => right.order - left.order);
}

function unreadReason(error) {
  if (error && error.code === 'ENOENT') return '不存在';
  if (error && error.code === 'EACCES') return '没有读取权限';
  return error && (error.code || error.message) ? error.code || error.message : '读取失败';
}

function looksBinary(file, size) {
  if (size === 0) return false;
  const sample = Buffer.alloc(Math.min(size, BINARY_SAMPLE_BYTES));
  let handle;
  try {
    handle = fs.openSync(file, 'r');
    const bytes = fs.readSync(handle, sample, 0, sample.length, 0);
    return sample.subarray(0, bytes).includes(0);
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

function explicitRecords(inputs) {
  const candidates = new Map();
  const unread = [];
  let readableInputs = 0;

  function addCandidate(file) {
    if (candidates.has(file)) return;
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isSymbolicLink() && stat.isFile()) candidates.set(file, stat);
    } catch (error) {
      unread.push({ path: file, reason: unreadReason(error) });
    }
  }

  function walk(directory) {
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true })
        .sort((left, right) => left.name.localeCompare(right.name, 'en-US'));
    } catch (error) {
      unread.push({ path: directory, reason: unreadReason(error) });
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const child = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) walk(child);
      } else if (entry.isFile()) {
        addCandidate(child);
      }
    }
  }

  for (const input of inputs) {
    const resolved = path.resolve(input);
    let stat;
    try {
      stat = fs.lstatSync(resolved);
      fs.accessSync(resolved, fs.constants.R_OK);
    } catch (error) {
      unread.push({ path: input, reason: unreadReason(error) });
      continue;
    }
    if (stat.isSymbolicLink()) {
      unread.push({ path: input, reason: '是软链，未跟随' });
      continue;
    }
    if (stat.isFile()) {
      readableInputs += 1;
      addCandidate(resolved);
    } else if (stat.isDirectory()) {
      readableInputs += 1;
      walk(resolved);
    } else {
      unread.push({ path: input, reason: '不是普通文件或目录' });
    }
  }

  if (readableInputs === 0) {
    const lines = ['没有可读的文件或目录。'];
    let shown = 0;
    for (const item of unread) {
      const line = `- ${item.path}：${item.reason}`;
      const remaining = unread.length - shown - 1;
      const candidate = [...lines, line];
      if (remaining > 0) candidate.push(`- 还有 ${remaining} 个没读成`);
      if (Array.from(candidate.join('\n')).length > 5200) break;
      lines.push(line);
      shown += 1;
    }
    if (shown < unread.length) lines.push(`- 还有 ${unread.length - shown} 个没读成`);
    throw new Error(lines.join('\n'));
  }

  // Sorted before the limits apply: a scope that is too big keeps its newest files.
  const newestFirst = [...candidates].sort(([, left], [, right]) => right.mtimeMs - left.mtimeMs);
  const records = [];
  let bytes = 0;
  let limited = null;
  for (const [file, stat] of newestFirst) {
    try {
      if (looksBinary(file, stat.size)) continue;
    } catch (error) {
      unread.push({ path: file, reason: unreadReason(error) });
      continue;
    }
    if (records.length >= MAX_SCOPE_FILES || bytes + stat.size > MAX_SCOPE_BYTES) {
      limited = { files: records.length, bytes };
      break;
    }
    bytes += stat.size;
    records.push({ path: file, label: file, order: stat.mtimeMs });
  }
  return { records, unread, limited };
}

function backendRefusal(status, result, home) {
  if (status >= 500 && result?.error === 'archive_unavailable') {
    return `${home ? '家里这只鼠的' : ''}原话读不了（HTTP ${status}），未翻找本机档案`;
  }
  if (status === 502) return '家连不上，未翻找本机档案';
  if (status === 400 && result?.homeError === 'invalid_recall_query') return '家那台的后台还是旧版，不认新的翻找参数，未翻找本机档案';
  if (status === 400 && [result?.error, result?.homeError].includes('invalid_recall_cursor')) {
    return '这个记号跟这次的词或窗口对不上，去掉 --before 从头搜，未翻找本机档案';
  }
  if (status === 400 && result?.error === 'invalid_recall_query') return '本机后台不认这次的翻找参数（HTTP 400），未翻找本机档案';
  if (status === 503 && result?.error === 'recall_busy') {
    return `${home ? '家里这只鼠的' : '本机'}检索正忙（全文索引用不了时一次只搜一个），过一会儿再搜，未翻找本机档案`;
  }
  return `${home ? '家' : '本机后台'}不认这扇窗或拒绝翻找（HTTP ${status}），未翻找本机档案`;
}

async function backendRecall({ term, open, before, page, mine }) {
  const home = Boolean(process.env.MOUSECREW_RECALL_HOME);
  if (!process.env.MOUSECREW_URL || !process.env.MOUSECREW_TOKEN) {
    throw new Error('拿不到本机后台地址或窗口令牌，不能搜原话');
  }
  let response;
  try {
    const url = new URL('/api/windows/self/recall', process.env.MOUSECREW_URL);
    url.search = new URLSearchParams({ term, ...(mine ? { mine: '1' } : {}), ...(before === null ? {} : { before }),
      ...(open === null ? {} : { message: String(open), page: String(page) }) });
    response = await fetch(url, { headers: { Authorization: `Bearer ${process.env.MOUSECREW_TOKEN}` },
      signal: AbortSignal.timeout(BACKEND_TIMEOUT_MS) });
  } catch (error) {
    if (error?.name === 'TimeoutError') {
      throw new Error(`本机后台 ${BACKEND_TIMEOUT_MS / 1000} 秒没回（可能正忙），未翻找本机档案`);
    }
    throw new Error('本机后台连不上，未翻找本机档案');
  }
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new Error(backendRefusal(response.status, result, home));
  if (typeof result?.output !== 'string') throw new Error('后台没有回有效的翻找结果');
  return result.output;
}

async function main() {
  try {
    const { term, open, before, page, paths, mine, record } = argumentsFrom(process.argv.slice(2));
    let records;
    let unread = [];
    let limited = null;
    let commandFlags = [];
    if (paths.length > 0) {
      ({ records, unread, limited } = explicitRecords(paths));
    } else if (record) {
      const raw = process.env.MOUSECREW_RECALL_RECORDS;
      if (!raw) throw new Error('不在 mousecrew 窗口环境里，拿不到这一窗的记录位置');
      records = recordFiles(raw);
      commandFlags = ['--record'];
    } else {
      process.stdout.write(`${await backendRecall({ term, open, before, page, mine })}\n`);
      return;
    }
    const output = await new RecallSearch().search(records, term, {
      open, page, paths, unread, limited, explicit: paths.length > 0,
      commandFlags,
    });
    process.stdout.write(`${output}\n`);
  } catch (error) {
    fail(error.message);
  }
}

void main();
