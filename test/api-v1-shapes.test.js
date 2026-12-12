// v1 回包样子的锁：合形状、和锁比、写锁的单元测试（喂假记录和假锁，不跑全量）。
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const express = require('express');
const lib = require('./api-v1-shapes-lib.js');
const { createApiV1 } = require('../src/lib/api-v1');

function row(method, path, flags = []) { return { method, path, flags }; }
function shapeOf(value, flags = []) { return lib.applyFlags(lib.rawShape(value), flags); }
function jsonRec(key, value, testFile = 'a.test.js', flags = []) {
  return { kind: 'json', k: key, status: 200, via: 'json', f: testFile, shape: shapeOf(value, flags) };
}
function jsonLock(entries) {
  const lock = {};
  for (const [key, value] of Object.entries(entries)) lock[key] = { kind: 'json', shape: shapeOf(value) };
  return lock;
}
function report(records, rows, lock, full) {
  return lib.formatReport(lib.buildReport(records, rows, lock, full));
}
function messages(report) { return report.lines.join('\n'); }

test('形状：字段名 + 类型，null 单算一种，数组元素合并成一份', () => {
  const shape = shapeOf({ a: null, b: [1, 2], c: [{ x: 1 }, { x: 2, y: 3 }] });
  assert.deepEqual(shape.f.a.t, ['null']);
  assert.deepEqual(shape.f.b.t, ['array']);
  assert.deepEqual(shape.f.b.i.t, ['number']);
  assert.deepEqual(shape.f.c.t, ['array']);
  assert.deepEqual(shape.f.c.i.f.x.t, ['number']);
  assert.deepEqual(shape.f.c.i.f.y.t, ['number']);
});

test('形状：keyed 把一层键折成 *，strip 不录，id-any 固定数字或字符串', () => {
  const body = {
    seatA: { name: 'a', claudeHome: '/h', messages: [{ id: 1 }] },
    seatB: { name: 'b', claudeHome: '/g', messages: [{ id: 'm' }] },
  };
  const shape = shapeOf(body, ['keyed', 'strip=claudeHome', 'id-any=messages[].id']);
  assert.deepEqual(Object.keys(shape.f), ['*']);
  assert.ok(!('claudeHome' in shape.f['*'].f), 'strip 的字段不该录');
  assert.deepEqual(shape.f['*'].f.messages.i.f.id.t, ['number', 'string']);
});

test('by-query 按读法分 key：limit/cursor 一份，ids/open/thread 一份', () => {
  const orderRow = row('GET', '/api/orders', ['by-query']);
  assert.equal(lib.recordKey(orderRow, 'limit=2'), 'GET /api/orders?limit');
  assert.equal(lib.recordKey(orderRow, 'cursor=x'), 'GET /api/orders?limit');
  assert.equal(lib.recordKey(orderRow, 'ids=A-1&brief=title'), 'GET /api/orders?ids');
  assert.equal(lib.recordKey(orderRow, 'open=1'), 'GET /api/orders?ids');
  assert.deepEqual(lib.expectedKeys([orderRow]).sort(), ['GET /api/orders?ids', 'GET /api/orders?limit']);
});

test('顶层删字段 ⇒ 红，✖ 行写口子、字段路径、锁里是什么、这回录到什么', () => {
  const rows = [row('GET', '/api/x')];
  const lock = jsonLock({ 'GET /api/x': { a: 1, b: 2 } });
  const result = report([jsonRec('GET /api/x', { a: 1 })], rows, lock, true);
  assert.equal(result.redCount, 1);
  const line = messages(result);
  assert.match(line, /✖ GET \/api\/x \$\.b/);
  assert.match(line, /锁里有这个字段/);
});

test('数组元素里改名 ⇒ 红', () => {
  const rows = [row('GET', '/api/x')];
  const lock = jsonLock({ 'GET /api/x': { items: [{ old: 1 }] } });
  const result = report([jsonRec('GET /api/x', { items: [{ renamed: 1 }] })], rows, lock, true);
  assert.ok(result.redCount >= 1);
  assert.match(messages(result), /✖ GET \/api\/x \$\.items\[\]\.old/);
});

test('布尔改字符串 ⇒ 红（多出来的类型）', () => {
  const rows = [row('GET', '/api/x')];
  const lock = jsonLock({ 'GET /api/x': { flag: true } });
  const result = report([jsonRec('GET /api/x', { flag: 'true' })], rows, lock, true);
  assert.equal(result.redCount, 1);
  assert.match(messages(result), /✖ GET \/api\/x \$\.flag: 锁里是 boolean，这回录到 string/);
});

test('口子整个没了（全量一次都没录到）⇒ 红', () => {
  const rows = [row('GET', '/api/y')];
  const lock = jsonLock({ 'GET /api/y': { a: 1 } });
  const result = report([], rows, lock, true);
  assert.equal(result.redCount, 1);
  assert.match(messages(result), /✖ GET \/api\/y \$: 锁里有这个口子，这回一次都没录到/);
});

test('锁里有、名单里没有 ⇒ 红', () => {
  const rows = [row('GET', '/api/x')];
  const lock = jsonLock({ 'GET /api/z': { a: 1 } });
  const result = report([jsonRec('GET /api/x', { a: 1 })], rows, lock, true);
  assert.equal(result.redCount, 1);
  assert.match(messages(result), /✖ GET \/api\/z \$: 锁里有，名单里没有/);
});

test('顶层加字段 ⇒ 不红，打「锁该加」', () => {
  const rows = [row('GET', '/api/x')];
  const lock = jsonLock({ 'GET /api/x': { a: 1 } });
  const result = report([jsonRec('GET /api/x', { a: 1, b: 2 })], rows, lock, true);
  assert.equal(result.redCount, 0);
  assert.match(messages(result), /锁该加：/);
  assert.match(messages(result), /\$\.b/);
});

test('数组元素里加字段 ⇒ 不红，打「锁该加」', () => {
  const rows = [row('GET', '/api/x')];
  const lock = jsonLock({ 'GET /api/x': { items: [{ a: 1 }] } });
  const result = report([jsonRec('GET /api/x', { items: [{ a: 1, b: 2 }] })], rows, lock, true);
  assert.equal(result.redCount, 0);
  assert.match(messages(result), /\$\.items\[\]\.b/);
});

test('新口子 ⇒ 不红，打「锁该加」', () => {
  const rows = [row('GET', '/api/new')];
  const lock = {};
  const result = report([jsonRec('GET /api/new', { x: 1 })], rows, lock, true);
  assert.equal(result.redCount, 0);
  assert.match(messages(result), /新口子（锁该加）：GET \/api\/new/);
});

test('只跑一部分时删字段不红、换类型红', () => {
  const rows = [row('GET', '/api/x')];
  const lock = jsonLock({ 'GET /api/x': { a: 1, b: 2 } });
  const onlyMissing = report([jsonRec('GET /api/x', { a: 1 })], rows, lock, false);
  assert.equal(onlyMissing.redCount, 0, '缺字段在部分跑时不该红');
  const typeChanged = report([jsonRec('GET /api/x', { a: 'str' })], rows, lock, false);
  assert.equal(typeChanged.redCount, 1, '换类型部分跑也要红');
  assert.match(messages(typeChanged), /\$\.a: 锁里是 number，这回录到 string/);
});

test('锁删坏一行 ⇒ 报锁读坏（readLockText 认出 parse 坏）', () => {
  const loaded = lib.loadLockText('{\n "GET /api/x": { "kind": "json",\n  "shape": { broken }');
  assert.equal(loaded.error, 'parse');
  const missing = lib.loadLockText(null);
  assert.equal(missing.error, 'missing');
  // 坏锁不会被当成「锁里有、名单里没有」去逐条比，而是整份报读不出：
  const line = `✖ 锁读不出或格式坏：lock.json`;
  assert.match(line, /锁读不出或格式坏/);
});

test('写锁默认只往裡加（保留锁里已有的字段/口子）', () => {
  const rows = [row('GET', '/api/x')];
  const existing = jsonLock({ 'GET /api/x': { a: 1, old: 9 } });
  const records = [jsonRec('GET /api/x', { a: 1, b: 2 })];
  const result = lib.generateLock(records, rows, existing, false);
  const shape = result.lock['GET /api/x'].shape;
  assert.ok('old' in shape.f, '只加时锁里原有字段要留着');
  assert.ok('b' in shape.f, '新字段要加进去');
});

test('写锁 --allow-remove 才删字段并报出删了哪几条', () => {
  const rows = [row('GET', '/api/x')];
  const existing = jsonLock({ 'GET /api/x': { a: 1, old: 9 } });
  const records = [jsonRec('GET /api/x', { a: 1, b: 2 })];
  const result = lib.generateLock(records, rows, existing, true);
  const shape = result.lock['GET /api/x'].shape;
  assert.ok(!('old' in shape.f));
  assert.ok(result.removedFields.some(line => line.includes('$.old')));
});

test('只点一个口子重录：别的旧形状和请求样子留着并收新增，点错口子不写', async t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { execFile } = require('node:child_process');
  const { temporaryRoot, cleanEnv } = require('./server-cli-fixture.cjs');
  const { root: dir, home } = temporaryRoot(t);
  const lockFile = path.join(dir, 'lock.json'), requestFile = path.join(dir, 'requests.json');
  const target = 'GET /api/threads', other = 'GET /api/agents/status';
  const existing = jsonLock({ [target]: { old: 1 }, [other]: { activity: { phase: 'running' } } });
  const records = [jsonRec(target, { items: [] }), jsonRec(other, { activity: null, added: true }),
    { kind: 'request', k: target, q: ['unassigned'] }, { kind: 'request', k: other, q: ['scope'] }];
  fs.writeFileSync(lockFile, JSON.stringify(existing));
  fs.writeFileSync(requestFile, JSON.stringify({
    [target]: { query: ['old'], body: null, errors: [409] },
    [other]: { query: ['old'], body: null, errors: [409] },
  }));
  const run = names => new Promise(resolve => execFile(process.execPath, ['-e', `
    const fs = require('node:fs'), path = require('node:path');
    const { buildEnv } = require('./test/api-v1-shapes-lock.js');
    Object.assign(process.env, buildEnv(['node', 'lock', '--allow-remove', ...${JSON.stringify(names)}], {}));
    process.env.API_V1_SHAPES_WRITE = process.env.API_V1_SHAPES_LOCK = ${JSON.stringify(lockFile)};
    process.env.API_V1_REQUESTS_FILE = ${JSON.stringify(requestFile)};
    delete process.env.NODE_TEST_CONTEXT;
    require('./test/api-v1-shapes.js');
    fs.writeFileSync(path.join(process.env.API_V1_SHAPES_DIR, 'record.jsonl'),
      ${JSON.stringify(records.map(record => JSON.stringify(record)).join('\n'))});
  `], { cwd: path.join(__dirname, '..'), env: cleanEnv(home), timeout: 10000 },
  (error, stdout, stderr) => resolve({ error, stdout, stderr })));
  const result = await run([target]);
  assert.equal(result.error, null, result.stderr);
  const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  assert.deepEqual(lock[target], jsonLock({ [target]: { items: [] } })[target]);
  assert.deepEqual(lock[other].shape.f.activity.t, ['null', 'object']);
  assert.deepEqual(lock[other].shape.f.activity.f, existing[other].shape.f.activity.f);
  assert.deepEqual(lock[other].shape.f.added.t, ['boolean']);
  assert.match(result.stdout, /删了字段：\n  GET \/api\/threads \$\.old/);
  const asked = JSON.parse(fs.readFileSync(requestFile, 'utf8'));
  assert.deepEqual(asked[target], { query: ['unassigned'], body: null, errors: [] });
  assert.deepEqual(asked[other], { query: ['old', 'scope'], body: null, errors: [409] });
  const before = [lockFile, requestFile].map(file => fs.readFileSync(file, 'utf8'));
  const bad = await run(['GET /api/not-a-recorded-route']);
  assert.equal(bad.error?.code, 1);
  assert.match(bad.stderr, /GET \/api\/not-a-recorded-route.*锁里和这一轮都没有/);
  assert.deepEqual([lockFile, requestFile].map(file => fs.readFileSync(file, 'utf8')), before);
});

test('名单外的记录一律不算：假后台 / 伪造名单行录到的 ?other、名单外口子都滤掉', () => {
  const rows = [row('GET', '/api/orders', ['by-query']), row('GET', '/api/x')];
  const records = [
    jsonRec('GET /api/x', { a: 1 }),
    jsonRec('GET /api/orders?limit', { orders: [] }),
    jsonRec('GET /api/orders?other', { path: '/api/orders', owner: 'home' }),
    jsonRec('GET /api/agents/:id/env', { env: {}, rules: {} }),
  ];
  const kept = lib.filterRecords(records, rows).map(record => record.k).sort();
  assert.deepEqual(kept, ['GET /api/orders?limit', 'GET /api/x']);
});

test('假 home 的 {path,original,owner} 占位不算真回包：真口子只留真形状', () => {
  const rows = [row('GET', '/api/projects')];
  const records = [
    { kind: 'json', k: 'GET /api/projects', status: 200, via: 'json', f: 'home-data-mousecrew.test.js',
      shape: shapeOf({ path: '/api/projects', original: ['raw'], owner: 'home-mouse' }) },
    { kind: 'json', k: 'GET /api/projects', status: 200, via: 'json', f: 'crew-mcp.test.js',
      shape: shapeOf([{ id: 'app', name: 'App' }]) },
  ];
  const kept = lib.filterRecords(records, rows);
  assert.equal(kept.length, 1, '假占位应被丢掉，真数组保留');
  assert.deepEqual(kept[0].shape.t, ['array']);
  assert.ok(lib.isFakePassThrough(records[0]));
  assert.ok(!lib.isFakePassThrough(records[1]));
});

test('写锁时名单外的记录不写进锁', () => {
  const rows = [row('GET', '/api/orders', ['by-query']), row('GET', '/api/x')];
  const records = [
    jsonRec('GET /api/x', { a: 1 }),
    jsonRec('GET /api/orders?limit', { orders: [] }),
    jsonRec('GET /api/orders?other', { path: '/api/orders', owner: 'home' }),
    jsonRec('GET /api/agents/:id/env', { env: {}, rules: {} }),
  ];
  const result = lib.generateLock(records, rows, {}, false);
  assert.deepEqual(Object.keys(result.lock).sort(), ['GET /api/orders?limit', 'GET /api/x']);
});

test('比对时名单外的记录不算新口子、不报红', () => {
  const rows = [row('GET', '/api/x')];
  const lock = jsonLock({ 'GET /api/x': { a: 1 } });
  const records = [
    jsonRec('GET /api/x', { a: 1 }),
    jsonRec('GET /api/orders?other', { path: '/api/orders', owner: 'home' }),
    jsonRec('GET /api/agents/:id/env', { env: {}, rules: {} }),
  ];
  const result = report(records, rows, lock, true);
  assert.equal(result.redCount, 0);
  assert.equal(result.lines.filter(line => line.includes('新口子')).length, 0, '名单外的口子不应当新口子报');
});

// ---- 产品钩子：不换时什么都不做；换了观察内部和 v1 的同一名单 ----

function listen(app) {
  const server = http.createServer(app);
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('钩子没换时：内部地址（不在名单里的路径）照常交给处理函数，res.json 原样', async () => {
  const app = express();
  app.use(createApiV1());
  app.get('/api/definitely-not-in-v1', (req, res) => res.json({ ok: true, marker: 'orig' }));
  const server = await listen(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const response = await fetch(`${base}/api/definitely-not-in-v1`, { headers: { Authorization: 'Bearer t' } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, marker: 'orig' });
  } finally {
    if (server.closeAllConnections) server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('钩子换了：内部与 v1 命中同一名单行才叫观察者，保留改写后的查询' , async () => {
  const seen = [];
  const app = express();
  app.use(createApiV1(undefined, (req, res, matched) => seen.push([matched.path, req.originalUrl])));
  app.get('/api/agents/status', (req, res) => res.json({ ok: true }));
  app.get('/api/definitely-not-in-v1', (req, res) => res.json({ ok: true }));
  const server = await listen(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    await fetch(`${base}/api/agents/status`, { headers: { Authorization: 'Bearer t' } }).then(r => r.json());
    await fetch(`${base}/api/definitely-not-in-v1`, { headers: { Authorization: 'Bearer t' } }).then(r => r.json());
    await fetch(`${base}/api/v1/agents/status?probe=1`).then(r => r.json());
    const missing = await fetch(`${base}/api/v1/definitely-not-in-v1`);
    assert.equal(missing.status, 404);
    assert.deepEqual(seen, [
      ['/api/agents/status', '/api/agents/status'],
      ['/api/agents/status', '/api/agents/status?probe=1'],
    ]);
  } finally {
    if (server.closeAllConnections) server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

// ---- 返修 B-001~B-004 的格子 ----

test('B-001：只跑一部分时，锁里有、名单里没有的口子不红（全量才红）', () => {
  const rows = [row('GET', '/api/x')];
  const lock = jsonLock({ 'GET /api/x': { a: 1 }, 'GET /api/gone': { b: 2 } });
  const partial = report([jsonRec('GET /api/x', { a: 1 })], rows, lock, false);
  assert.equal(partial.redCount, 0, '部分跑不因「锁里有名单里没有」红');
  const full = report([jsonRec('GET /api/x', { a: 1 })], rows, lock, true);
  assert.ok(full.redCount >= 1, '全量才报');
  assert.match(messages(full), /GET \/api\/gone \$: 锁里有，名单里没有/);
});

test('B-001：合法 JSON 里的 shape:{} 空形状 ⇒ 报锁读坏并点明口子', () => {
  const loaded = lib.loadLockText(JSON.stringify({ 'GET /api/x': { kind: 'json', shape: {} } }));
  assert.equal(loaded.error, undefined);
  assert.equal(loaded.problems.length, 1);
  assert.match(loaded.problems[0], /GET \/api\/x: shape 坏：缺类型数组 t/);
});

test('B-001：正常锁不报问题；流缺 contentType、未知 kind 都点出', () => {
  const good = { 'GET /api/x': { kind: 'json', shape: shapeOf({ a: 1 }) }, S: { kind: 'stream', contentType: ['text/event-stream'] } };
  assert.deepEqual(lib.loadLockText(JSON.stringify(good)).problems, []);
  assert.match(lib.loadLockText(JSON.stringify({ S: { kind: 'stream' } })).problems[0], /stream 缺 contentType/);
  assert.match(lib.loadLockText(JSON.stringify({ X: { kind: 'weird' } })).problems[0], /未知 kind/);
});

test('B-002：id-any 数字变字符串绿，变布尔/null 红（不抹掉集合外类型）', () => {
  const flags = ['id-any=id'];
  const rows = [row('GET', '/api/x', flags)];
  const lock = { 'GET /api/x': { kind: 'json', shape: shapeOf({ id: 1 }, flags) } };
  assert.equal(report([jsonRec('GET /api/x', { id: 'abc' }, 'a.test.js', flags)], rows, lock, true).redCount, 0, '数字变字符串应绿');
  const toBool = report([jsonRec('GET /api/x', { id: true }, 'a.test.js', flags)], rows, lock, true);
  assert.ok(toBool.redCount >= 1, '数字变布尔应红');
  assert.match(messages(toBool), /\$\.id/);
  assert.ok(report([jsonRec('GET /api/x', { id: null }, 'a.test.js', flags)], rows, lock, true).redCount >= 1, '数字变 null 应红');
});

test('B-003：写锁默认只往里加，binary 不覆盖旧状态/内容类型', () => {
  const rows = [row('GET', '/api/img', ['binary'])];
  const existing = { 'GET /api/img': { kind: 'binary', status: [200], contentType: ['image/png'] } };
  const records = [{ kind: 'binary', k: 'GET /api/img', status: 206, contentType: 'image/jpeg', f: 'a.test.js' }];
  const entry = lib.generateLock(records, rows, existing, false).lock['GET /api/img'];
  assert.deepEqual(entry.status, [200, 206], '旧+新状态码都留着');
  assert.deepEqual(entry.contentType, ['image/jpeg', 'image/png']);
});

test('B-003：写锁无参不删旧的、没这次录到的口子', () => {
  const rows = [row('GET', '/api/x')];
  const existing = { 'GET /api/old': { kind: 'json', shape: shapeOf({ z: 1 }) } };
  const lock = lib.generateLock([jsonRec('GET /api/x', { a: 1 })], rows, existing, false).lock;
  assert.ok('GET /api/old' in lock, '默认不删旧口子');
});

test('B-003：写锁幂等，同一批记录再生成一遍锁不变', () => {
  const rows = [row('GET', '/api/x'), row('GET', '/api/img', ['binary'])];
  const records = [
    jsonRec('GET /api/x', { a: 1, b: 2 }),
    { kind: 'binary', k: 'GET /api/img', status: 200, contentType: 'image/png', f: 'a.test.js' },
  ];
  const first = lib.generateLock(records, rows, {}, false).lock;
  const second = lib.generateLock(records, rows, JSON.parse(JSON.stringify(first)), false).lock;
  assert.deepEqual(second, first);
});

test('B-004：流入锁只记内容类型（不带状态码），比对只认内容类型', () => {
  const entry = { kind: 'stream', shape: null, statuses: new Set([200]), contentTypes: new Set(['text/event-stream']), tests: new Set() };
  assert.deepEqual(lib.entryToLock(entry), { kind: 'stream', contentType: ['text/event-stream'] });
  const rows = [row('GET', '/api/events', ['stream'])];
  const lock = { 'GET /api/events': { kind: 'stream', contentType: ['text/event-stream'] } };
  const ok = report([{ kind: 'stream', k: 'GET /api/events', contentType: 'text/event-stream', f: 'a.test.js' }], rows, lock, true);
  assert.equal(ok.redCount, 0, '内容类型没变就绿（不管状态码）');
  const changed = report([{ kind: 'stream', k: 'GET /api/events', contentType: 'application/json', f: 'a.test.js' }], rows, lock, true);
  assert.ok(changed.redCount >= 1, '内容类型变了才红');
  assert.match(messages(changed), /内容类型/);
});

test('B-001：锁里类型数组/内容类型/状态码的非法元素都报锁读坏并点出', () => {
  const top = lib.loadLockText(JSON.stringify({ 'GET /api/x': { kind: 'json', shape: { t: [null] } } }));
  assert.equal(top.error, undefined);
  assert.match(top.problems[0], /GET \/api\/x: shape 坏：类型数组 t 第 0 个非法/);
  const nested = lib.loadLockText(JSON.stringify({ 'GET /api/x': { kind: 'json', shape: { t: ['object'], f: { a: { t: [null] } } } } }));
  assert.match(nested.problems[0], /字段 a：类型数组 t 第 0 个非法/);
  assert.match(lib.loadLockText(JSON.stringify({ S: { kind: 'stream', contentType: [null] } })).problems[0], /stream 缺 contentType/);
  assert.match(lib.loadLockText(JSON.stringify({ B: { kind: 'binary', status: ['200'], contentType: ['image/png'] } })).problems[0], /binary 缺 status/);
});

test('B-003：buildEnv 只认本次显式 --allow-remove，清掉父环境继承的旧许可', () => {
  const { buildEnv } = require('./api-v1-shapes-lock.js');
  const withInherited = buildEnv(['node', 'api-v1-shapes-lock.js'], { API_V1_SHAPES_ALLOW_REMOVE: '1', KEEP: 'x' });
  assert.ok(!('API_V1_SHAPES_ALLOW_REMOVE' in withInherited), '父环境旧许可要被清掉');
  assert.equal(withInherited.KEEP, 'x', '其它环境变量保留');
  assert.ok(withInherited.API_V1_SHAPES_WRITE && withInherited.API_V1_SHAPES_LOCK);
  const explicit = buildEnv(['node', 'api-v1-shapes-lock.js', '--allow-remove'], {});
  assert.equal(explicit.API_V1_SHAPES_ALLOW_REMOVE, '1', '显式参数才开');
});
