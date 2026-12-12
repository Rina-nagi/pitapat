// v1 回包样子和请求样子：跑根测试时录「名单里的内部/v1 口子经真处理函数回的 2xx 样子」和「收到的查询参数名、
// 正文字段名和类型、真写出去的出错状态码」，跑完在总调度进程里和锁、和 docs/api-v1/requests.json 比。
// 走 package.json 的 test 脚本 --require 进来，照 test/clean-caller-env.js 换钩子的样子：
//   - 测试子进程（有 NODE_TEST_CONTEXT）：把 createApiV1 换一版，给内部和 v1 两支挂上同一个观察者，
//     每个回包只录字段名 + 类型（不存值），按 pid 落进这趟的临时目录。
//   - 总调度进程（没有 NODE_TEST_CONTEXT）：建临时目录、让子进程继承，自己在 exit 时读全部记录、和锁比。
// 产品代码只在 createApiV1 露一个钩子（第二参数），不换时什么都不做。
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const lib = require('./api-v1-shapes-lib.js');
const requests = require('./api-v1-requests-lib.js');
const { pagedField } = require('../src/lib/api-v1.js');

const ROOT = path.join(__dirname, '..');
const ROUTES_FILE = path.join(ROOT, 'src', 'lib', 'api-v1-routes.tsv');

if (!process.env.NODE_TEST_CONTEXT) runScheduler();
else runWorker();

// ---------- 总调度进程 ----------

function runScheduler() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-v1-shapes-'));
  process.env.API_V1_SHAPES_DIR = dir;
  process.on('exit', () => {
    try {
      finish(dir);
    } catch (error) {
      console.error(`api-v1-shapes: ${error && error.stack ? error.stack : error}`);
      process.exitCode = 1;
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  });
}

function finish(dir) {
  const all = readRecords(dir);
  const records = all.filter(record => record.kind !== 'request');
  const rows = require(path.join(ROOT, 'src', 'lib', 'api-v1.js')).readRoutes(ROUTES_FILE);
  const asked = requests.collect(all, rows);
  const writeTo = process.env.API_V1_SHAPES_WRITE;
  if (writeTo) return writeLock(records, rows, writeTo, asked);
  compareLock(records, rows);
  compareRequests(asked, requests.errorSources(all, rows));
}

function readRecords(dir) {
  const records = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue;
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n')) {
      if (!line) continue;
      try { records.push(JSON.parse(line)); } catch {}
    }
  }
  return records;
}

function lockPath() {
  return process.env.API_V1_SHAPES_LOCK || path.join(ROOT, 'test', 'fixtures', 'api-v1-shapes.lock.json');
}

function loadLock() {
  const file = lockPath();
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function compareLock(records, rows) {
  const file = lockPath();
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  const loaded = lib.loadLockText(text);
  if (loaded.error) {
    console.error(`✖ 锁读不出或格式坏：${file}`);
    process.exitCode = 1;
    return;
  }
  if (loaded.problems && loaded.problems.length) {
    console.error(`✖ 锁读坏：${file}`);
    for (const problem of loaded.problems) console.error(`  ✖ ${problem}`);
    process.exitCode = 1;
    return;
  }
  const report = lib.buildReport(records, rows, loaded.value, isFullRun());
  const formatted = lib.formatReport(report);
  for (const line of formatted.lines) console.error(line);
  if (formatted.redCount) process.exitCode = 1;
}

function requestsPath() {
  return process.env.API_V1_REQUESTS_FILE || path.join(ROOT, 'docs', 'api-v1', 'requests.json');
}

function readRequests() {
  const file = requestsPath();
  return requests.loadText(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
}

function compareRequests(asked, sources) {
  const loaded = readRequests();
  if (loaded.error) {
    console.error(`✖ 请求样子文件读不出或格式坏（${loaded.error}）：${requestsPath()}`);
    process.exitCode = 1;
    return;
  }
  const lines = requests.staleLines(loaded.value, asked, sources);
  if (!lines.length) return;
  for (const line of lines) console.error(line);
  console.error('请求样子文件过期：跑 npm run api-v1-lock（重录完会接着重新生成接口文档）；带 5xx 的那几行先查括号里那几份测试为什么回 5xx，查清前别重录');
  process.exitCode = 1;
}

function writeRequests(asked, allowRemove) {
  const loaded = readRequests();
  const next = requests.union(loaded.value || {}, asked);
  for (const key of Object.keys(next)) {
    if (!lib.removalAllowed(key, allowRemove)) continue;
    if (key in asked) next[key] = asked[key];
    else delete next[key];
  }
  fs.mkdirSync(path.dirname(requestsPath()), { recursive: true });
  fs.writeFileSync(requestsPath(), `${JSON.stringify(next, null, 1)}\n`);
  console.log(`写请求样子：${requestsPath()}，共 ${Object.keys(next).length} 个口子`);
}

function writeLock(records, rows, file, asked) {
  if (process.exitCode) {
    console.error(`api-v1-shapes: 测试有失败（exit ${process.exitCode}），不写锁`);
    return;
  }
  const existing = loadLock() || {};
  const permission = process.env.API_V1_SHAPES_ALLOW_REMOVE;
  const allowRemove = !permission ? false : permission === '1' ? true : JSON.parse(permission);
  const result = lib.generateLock(records, rows, existing, allowRemove);
  writeRequests(asked, allowRemove);
  fs.writeFileSync(file, `${JSON.stringify(result.lock, null, 1)}\n`);
  const total = Object.keys(result.lock).length;
  console.log(`写锁：${file}，共 ${total} 个口子（新加 ${result.addedKeys.length}）`);
  if (result.removedKeys.length) console.log(`删了口子：${result.removedKeys.join(', ')}`);
  if (result.removedFields.length) console.log(`删了字段：\n  ${result.removedFields.join('\n  ')}`);
}

// 这趟跑的是不是 test/*.test.js 全部（决定「锁里有、这回没录到」要不要判红）。
function isFullRun() {
  let all;
  try { all = fs.readdirSync(__dirname).filter(name => name.endsWith('.test.js')); } catch { return false; }
  if (!all.length) return false;
  const given = new Set(process.argv.filter(arg => arg.endsWith('.test.js')).map(arg => path.basename(arg)));
  if (given.size !== all.length) return false;
  return all.every(name => given.has(name));
}

// ---------- 测试子进程 ----------

function runWorker() {
  const dir = process.env.API_V1_SHAPES_DIR;
  if (!dir) return;
  const apiV1 = require(path.join(ROOT, 'src', 'lib', 'api-v1.js'));
  const original = apiV1.createApiV1;
  apiV1.createApiV1 = function createApiV1WithShapes(file, observer) {
    return original(file, observer || makeObserver(dir));
  };
}

const seen = new Set();

function makeObserver(dir) {
  const testFile = path.basename(process.argv.find(arg => arg.endsWith('.test.js')) || process.argv[1] || '?');
  return function observe(req, res, row) {
    const kind = responseKind(row.flags);
    const query = queryOf(req.originalUrl);
    const key = lib.recordKey(row, query);
    const paged = pagedField(row, query);
    watchRequest(dir, req, res, key, testFile);
    let done = false;
    const emit = record => {
      if (done) return;
      done = true;
      writeRecord(dir, { ...record, kind, k: key, f: testFile });
    };
    if (kind === 'stream') return watchStream(res, emit);
    wrapJson(res, row, emit, paged);
    wrapEnd(res, kind, row, emit, paged);
  };
}

// 正文要等 express.json 跑完才有，收尾时再读。单元测试直接拿没有收尾事件的假回包调中间件，那种录不到结果，整条不录。
// 出错码只认发过 finish 的回包：连接先被掐了（收尾时 closeAllConnections），处理函数还会接着跑完、设上状态码，
// 而回包的 close 要等到事件循环的关闭阶段才来；Express 4 的 next('router') 推到 setImmediate，正好排在它前面。
function watchRequest(dir, req, res, key, testFile) {
  if (typeof res.once !== 'function') return;
  writeRecord(dir, { kind: 'request', k: key, q: requests.queryNames(req.originalUrl) });
  let written = false;
  res.once('finish', () => { written = true; });
  res.once('close', () => {
    if (!written && res.statusCode >= 400) return;
    const record = requests.outcome(key, req.body, res.statusCode);
    if (record) writeRecord(dir, { ...record, f: testFile });
  });
}

function responseKind(flags) {
  if (flags.includes('stream')) return 'stream';
  if (flags.includes('binary')) return 'binary';
  if (flags.includes('empty')) return 'empty';
  return 'json';
}

function queryOf(url) {
  const text = String(url || '');
  const index = text.indexOf('?');
  return index === -1 ? '' : text.slice(index + 1);
}

function contentType(res) {
  return String(res.getHeader('Content-Type') || '').split(';')[0] || null;
}

function shapeRecord(body, row, res, via, paged) {
  try {
    return { kind: 'json', status: res.statusCode, via, shape: lib.applyFlags(lib.rawShape(body), row.flags, paged) };
  } catch {
    return { kind: 'json', status: res.statusCode, via, shape: { t: ['object'], f: {} } };
  }
}

function wrapJson(res, row, emit, paged) {
  const json = res.json;
  res.json = function patchedJson(body) {
    if (res.statusCode >= 200 && res.statusCode < 300) emit(shapeRecord(body, row, res, 'json', paged));
    return json.apply(this, arguments);
  };
}

function wrapEnd(res, kind, row, emit, paged) {
  res.end = function patchedEnd(chunk) {
    if (!res.__apiV1ShapesDone && res.statusCode >= 200 && res.statusCode < 300) {
      res.__apiV1ShapesDone = true;
      const type = contentType(res);
      if (kind === 'json' && chunk && /json/i.test(type || '')) {
        try { emit(shapeRecord(JSON.parse(String(chunk)), row, res, 'end', paged)); } catch { emitEmpty(res, kind, emit); }
      } else if (kind !== 'json') {
        emit({ kind, status: res.statusCode, contentType: type });
      }
    }
    return Object.getPrototypeOf(res).end.apply(this, arguments);
  };
}

function emitEmpty(res, kind, emit) {
  emit({ kind, status: res.statusCode, contentType: contentType(res) });
}

function watchStream(res, emit) {
  res.write = function patchedWrite() {
    if (!res.__apiV1ShapesDone && res.statusCode >= 200 && res.statusCode < 300) {
      res.__apiV1ShapesDone = true;
      emit({ kind: 'stream', contentType: contentType(res) });
    }
    return Object.getPrototypeOf(res).write.apply(this, arguments);
  };
}

function writeRecord(dir, record) {
  const line = JSON.stringify(record);
  if (seen.has(line)) return;
  seen.add(line);
  try { fs.appendFileSync(path.join(dir, `${process.pid}.jsonl`), `${line}\n`); } catch {}
}
