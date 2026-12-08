'use strict';

// docs/api-v1/requests.json 过期就红：这回录到、文件里没有的查询参数、正文字段、正文类型、出错码、口子，逐条报。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const requests = require('./api-v1-requests-lib.js');
const shapes = require('./api-v1-shapes-lib.js');
const { temporaryRoot } = require('./server-cli-fixture.cjs');

const ROWS = [
  { method: 'POST', path: '/api/agent/:id/chat', flags: [] },
  { method: 'GET', path: '/api/orders', flags: ['by-query'] },
];
const CHAT = 'POST /api/agent/:id/chat';

function recorded(...records) {
  return requests.collect(records.map(record => ({ kind: 'request', ...record })), ROWS);
}

test('录到的跟文件一样就不报；多一个参数、字段、类型、出错码、口子各报一条；写回只往里加', () => {
  const base = recorded(
    { k: CHAT, q: [] },
    requests.outcome(CHAT, { message: 'hi' }, 200),
    requests.outcome(CHAT, { message: 1 }, 400),
    { k: 'GET /api/orders?limit', q: ['limit'] },
    { k: 'GET /api/orders?other', q: ['status'] },
    requests.outcome('GET /api/orders?other', undefined, 400),
    { k: 'GET /api/nope', q: ['x'] },
  );
  assert.deepEqual(Object.keys(base), ['GET /api/orders?limit', 'GET /api/orders?other', CHAT], '名单外的口子不录，口子按名字排');
  assert.deepEqual(base['GET /api/orders?other'].errors, [400], '分读法的口子哪种读法参数都没带、回了出错码，也录');
  assert.deepEqual(base[CHAT].errors, [400]);
  assert.deepEqual(requests.staleLines(base, base), []);

  const grown = recorded(
    { k: CHAT, q: ['dry'] },
    requests.outcome(CHAT, { message: true, clientMessageId: 'x' }, 200),
    requests.outcome(CHAT, { message: 'x' }, 413),
    { k: 'GET /api/orders?ids', q: ['ids'] },
  );
  const lines = requests.staleLines(base, grown);
  for (const pattern of [/查询参数 dry/, /出错状态码 413/, /\$\.message: 文件里是 string，这回录到 boolean/,
    /\$\.clientMessageId: 文件里没有这个字段/, /GET \/api\/orders\?ids: 请求样子文件里没有这个口子/]) {
    assert.ok(lines.some(line => pattern.test(line)), `该报没报：${pattern}\n${lines.join('\n')}`);
  }

  const merged = requests.union(base, grown);
  assert.deepEqual(requests.staleLines(merged, grown), []);
  assert.deepEqual(requests.staleLines(merged, base), [], '只往里加，原来有的都还在');
  assert.equal(requests.outcome(CHAT, {}, 200), null, '没正文、没出错就不录');
  assert.deepEqual(requests.outcome(CHAT, { message: 1, source: 'x' }, 400), { kind: 'request', k: CHAT, s: 400 }, '被拒那次只录出错码，正文不录');
  assert.equal(shapes.formatTypes(base[CHAT].body.f.message.t), 'string', '被拒的 number 没并进正文类型');
  assert.equal(requests.loadText('[]').error, 'shape');
});

test('出错码报红带上录到它的测试文件：几份都列、按名字排；没带文件名的照样报；文件名不进文件', () => {
  const base = recorded({ k: CHAT, q: [] });
  const records = [
    { k: CHAT, q: [] },
    { ...requests.outcome(CHAT, {}, 500), f: 'z-home.test.js' },
    { ...requests.outcome(CHAT, {}, 500), f: 'a-member.test.js' },
    { ...requests.outcome(CHAT, {}, 500), f: 'a-member.test.js' },
    requests.outcome(CHAT, {}, 404),
  ].map(record => ({ kind: 'request', ...record }));
  const fresh = requests.collect(records, ROWS);
  assert.deepEqual(requests.staleLines(base, fresh, requests.errorSources(records, ROWS)),
    [`✖ ${CHAT}: 出错状态码 404, 500（录到它的：a-member.test.js、z-home.test.js） 文件里没有`]);
  assert.deepEqual(requests.staleLines(base, fresh), [`✖ ${CHAT}: 出错状态码 404, 500 文件里没有`], '不给来源跟改前一样');
  const plain = requests.collect(records.map(({ f, ...rest }) => rest), ROWS);
  assert.deepEqual(fresh, plain, '文件名不进文件');
  assert.deepEqual(requests.union(base, fresh), requests.union(base, plain));
});

// 子进程里起一个挂着录样器的后台：录到自己那份目录，不混进这一趟全量的记录。
// 掐掉的两个请求一个 json() 收尾、一个 end() 收尾：end() 那种连接断了 writableFinished 也是 true，只有 finish 分得清。
const UNDELIVERED = `
const http = require('node:http');
const express = require('express');
require('./test/api-v1-shapes.js');
const { createApiV1 } = require('./src/lib/api-v1.js');
let arrived = 0;
let reached;
const inHandler = new Promise(resolve => { reached = resolve; });
let release;
const gate = new Promise(resolve => { release = resolve; });
const app = express();
app.use(createApiV1());
app.get('/api/projects', async (req, res) => {
  if (!req.query.archived) return res.status(500).json({ error: 'written' });
  if (++arrived === 2) reached();
  await gate;
  if (req.query.archived === 'json') res.status(503).json({ error: 'not written' });
  else res.status(504).end();
});
const get = route => new Promise(resolve => http.get(base + route, res => {
  res.resume();
  res.on('end', () => resolve(res.statusCode));
}).on('error', error => resolve(error.code)));
const server = http.createServer(app);
let base;
server.listen(0, '127.0.0.1', async () => {
  base = 'http://127.0.0.1:' + server.address().port;
  const written = await get('/api/projects');
  const cut = Promise.all([get('/api/projects?archived=json'), get('/api/projects?archived=end')]);
  await inHandler;
  server.closeAllConnections();
  setImmediate(release);
  const client = await cut;
  await new Promise(resolve => server.close(resolve));
  await new Promise(resolve => setTimeout(resolve, 50));
  process.stdout.write(JSON.stringify({ written, client }));
});
`;

test('连接先被掐、处理函数后来才设上的出错码不录（客户端收不到）；写出去的出错码照录', async t => {
  const dir = temporaryRoot(t).root;
  const { stdout } = await execFile(process.execPath, ['-e', UNDELIVERED], {
    cwd: path.join(__dirname, '..'), timeout: 15000,
    env: { PATH: process.env.PATH, NODE_TEST_CONTEXT: 'child-v8', API_V1_SHAPES_DIR: dir },
  });
  const seen = JSON.parse(stdout);
  assert.equal(seen.written, 500);
  assert.deepEqual(seen.client, ['ECONNRESET', 'ECONNRESET'], '掐掉的两个请求回包都没写到客户端');
  const statuses = fs.readdirSync(dir).filter(name => name.endsWith('.jsonl'))
    .flatMap(name => fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)))
    .filter(record => record.kind === 'request' && record.s).map(record => record.s);
  assert.deepEqual(statuses, [500], '只录写出去的 500，不录连接断了以后才设上的 503、504');
});
