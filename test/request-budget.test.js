'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { build } = require('../src/server');
const { normalizeAgent } = require('../src/config');
const { createRequestBudget, countQuery, readCaps } = require('../src/lib/request-budget');

const TOKEN = 'fixture-server-token';
const PLAN_BASE_QUERIES = 13;

async function boot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-budget-'));
  const tokenFile = path.join(dir, 'auth.json');
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'main-agent.json'), JSON.stringify({ workspace: 'seat' }));
  const workspaces = [{ id: 'seat', displayName: 'Seat', workDir: dir }];
  const roster = [{ id: 'main', workspace: 'seat', transport: 'local', displayName: 'Main', repos: ['app'] }];
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: roster }));
  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'discovery.json'), claudeAccountsDir: path.join(dir, 'accounts'),
    tokenFile, projects: [{ id: 'app', name: 'App', prefix: 'APP' }], workspaces,
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
  };
  const ctx = build({ config, agents: roster.map((row) => normalizeAgent(row, workspaces)), roster, agentsFile });
  const sent = [];
  ctx.dispatcher.deliverDirect = async (id, msg) => { sent.push({ id, msg }); };
  const server = http.createServer(ctx.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const streams = [];
  t.after(async () => {
    for (const req of streams) req.destroy();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    ctx.meetings.detach(); ctx.projectDocuments.detach(); ctx.hub.detach(); ctx.dispatcher.detach();
    ctx.lifetick.stop(); ctx.manager.destroyAll(); ctx.logbook.close(); await ctx.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const call = (method, route, body) => fetch(base + route, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

  const ok = async (method, route, body) => {
    const got = await call(method, route, body);
    assert.equal(got.status, 200, `${method} ${route}: ${JSON.stringify(got.body)}`);
    return got;
  };

  const makeThread = (name, planItems = 0) => ok('POST', '/api/threads', {
    name, owner: 'seat', status: 'building', kind: 'main', project: 'app', goal: 'g',
  }).then(() => (planItems > 0
    ? ok('POST', `/api/threads/${name}/plan`, { items: Array.from({ length: planItems }, (_, i) => `step ${i}`) })
    : null));

  const settle = () => new Promise((resolve) => setTimeout(resolve, 250));

  const openStream = (route = '/api/group/events') => new Promise((resolve, reject) => {
    const req = http.get(`${base}${route}`, { headers: { Authorization: `Bearer ${TOKEN}` } }, (res) => {
      assert.equal(res.statusCode, 200);
      assert.match(String(res.headers['content-type']), /^text\/event-stream/);
      res.once('data', () => resolve(req));
    });
    req.on('error', reject);
    streams.push(req);
  });

  return { ctx, sent, call, ok, makeThread, settle, openStream };
}

const bodyOf = (sent) => sent.map((item) => item.msg).join('\n---\n');

async function mini(t, budget, routes) {
  const app = express();
  app.use(budget.middleware);
  routes(app);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

const until = async (check, timeoutMs = 5000) => {
  const started = Date.now();
  for (;;) {
    if (check()) return;
    if (Date.now() - started > timeoutMs) throw new Error('condition did not settle');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

test('30 条线的分页列表不报；超过预算的路由按实际查询数报一次，重复请求不再报', async (t) => {
  const { sent, call, ok, makeThread, settle } = await boot(t);
  for (let i = 0; i < 30; i += 1) await makeThread(`T${i}`, 2);
  sent.length = 0;

  assert.equal((await call('GET', '/api/threads')).body.code, 'list_needs_page');
  const listed = await ok('GET', '/api/threads?limit=50');
  assert.equal(listed.body.threads.length, 30);
  await settle();
  assert.deepEqual(sent, []);

  const reports = [];
  const budget = createRequestBudget({ report: (agent, message) => reports.push(message), sender: () => 'main' });
  const base = await mini(t, budget, app => app.get('/cost', (req, res) => {
    for (let i = 0; i < 61; i++) countQuery();
    res.json({ ok: true });
  }));
  await fetch(`${base}/cost`).then(response => response.json());
  await until(() => reports.length === 1);
  assert.match(reports[0], /^【壳子报的，不是哪个窗口自己说的】/);
  assert.match(reports[0], /GET \/cost 这一次查库 61 次/);
  assert.match(reports[0], /查库 61 次、往家发请求 0 次，合计 61 次，门槛是 20 次/);
  assert.match(reports[0], /读后台配方「给界面看的」/);
  await fetch(`${base}/cost`).then(response => response.json());
  await settle();
  assert.equal(reports.length, 1, '同一条路由同一个进程里只报一次');
});

test('30 条线时一条只查一两下库的读接口不报', async (t) => {
  const { sent, ok, makeThread, settle } = await boot(t);
  for (let i = 0; i < 30; i += 1) await makeThread(`T${i}`, 2);
  sent.length = 0;

  await ok('GET', '/api/group/history?limit=10');
  await ok('GET', '/api/orders?open=1');
  await settle();
  assert.deepEqual(sent, []);
});

test('2 秒里同一条路由 40 次报一次；隔开发的 40 次不报', async (t) => {
  const tight = await boot(t);
  tight.sent.length = 0;
  await Promise.all(Array.from({ length: 40 }, () => tight.ok('GET', '/api/group/history?limit=10')));
  await tight.settle();
  assert.equal(tight.sent.length, 1, bodyOf(tight.sent));
  assert.match(tight.sent[0].msg, /GET \/api\/group\/history 在 2 秒里来了 31 次，门槛是 30 次/);

  const spaced = await boot(t);
  spaced.sent.length = 0;
  for (let i = 0; i < 40; i += 1) {
    await spaced.ok('GET', '/api/group/history?limit=10');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await spaced.settle();
  assert.deepEqual(spaced.sent, []);
});

test('31 个请求 300 毫秒里到达：顺序完成报一次，倒序完成也报一次', async (t) => {
  for (const order of ['forward', 'reverse']) {
    const reports = [];
    const budget = createRequestBudget({ report: (agent, message) => { reports.push(message); }, sender: () => 'main' });
    const waiting = [];
    const base = await mini(t, budget, (app) => {
      app.get('/pace', (req, res) => { waiting.push(res); });
    });
    const answered = Array.from({ length: 31 }, () => fetch(`${base}/pace`).then((r) => r.text()));
    await until(() => waiting.length === 31);
    const endOrder = order === 'forward' ? [...waiting] : [...waiting].reverse();
    for (const res of endOrder) {
      res.end('{}');
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    await Promise.all(answered);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(reports.length, 1, `${order} 完成顺序：${reports.join('\n')}`);
    assert.match(reports[0], /GET \/pace 在 2 秒里来了 31 次/);
  }
});

test('31 个不同 id 走同一条路由模板：归并成一条路由报一次', async (t) => {
  const { sent, ok, call, settle } = await boot(t);
  for (let i = 0; i < 31; i += 1) {
    await ok('POST', '/api/threads', { name: `D${i}`, owner: 'seat', status: 'building', kind: 'main', project: 'app', goal: 'g' });
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  sent.length = 0;

  await Promise.all(Array.from({ length: 31 }, (_, i) => call('GET', `/api/threads/D${i}`)));
  await settle();
  assert.equal(sent.length, 1, bodyOf(sent));
  assert.match(sent[0].msg, /GET \/api\/threads\/:name 在 2 秒里来了 31 次/);
});

test('31 个请求 300 毫秒里到达、最后一个慢回、中途另一条路由收尾，也报一次', async (t) => {
  const reports = [];
  const budget = createRequestBudget({ report: (agent, message) => { reports.push(message); }, sender: () => 'main' });
  const waiting = [];
  const base = await mini(t, budget, (app) => {
    app.get('/pace', (req, res) => { waiting.push(res); });
    app.get('/other', (req, res) => res.json({ ok: true }));
  });
  const answered = Array.from({ length: 31 }, () => fetch(`${base}/pace`).then((r) => r.text()));
  await until(() => waiting.length === 31);
  for (const res of waiting.slice(0, 30)) {
    res.end('{}');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  await new Promise((resolve) => setTimeout(resolve, 2400));
  await fetch(`${base}/other`);
  await new Promise((resolve) => setTimeout(resolve, 50));
  waiting[30].end('{}');
  await Promise.all(answered);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(reports.length, 1, reports.join('\n'));
  assert.match(reports[0], /GET \/pace 在 2 秒里来了 31 次/);
});

test('后来的完成不能擦掉还没判完的旧到达窗口：新批次先回、旧批次最后回，仍报一次', async (t) => {
  const reports = [];
  const budget = createRequestBudget({ report: (agent, message) => { reports.push(message); }, sender: () => 'main' });
  const waiting = [];
  const base = await mini(t, budget, (app) => {
    app.get('/batch', (req, res) => { waiting.push(res); });
  });
  const answered = Array.from({ length: 31 }, () => fetch(`${base}/batch`).then((r) => r.text()));
  await until(() => waiting.length === 31);
  for (const res of waiting.slice(0, 30)) {
    res.end('{}');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  await new Promise((resolve) => setTimeout(resolve, 2300));
  const late = fetch(`${base}/batch`).then((r) => r.text());
  await until(() => waiting.length === 32);
  waiting[31].end('{}');
  await late;
  await new Promise((resolve) => setTimeout(resolve, 100));
  waiting[30].end('{}');
  await Promise.all(answered);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(reports.length, 1, reports.join('\n'));
  assert.match(reports[0], /GET \/batch 在 2 秒里来了 31 次/);
});

test('过期没再访问的频率桶也回收，报过的路由还是只报一次', async (t) => {
  const reports = [];
  const budget = createRequestBudget({ report: (agent, message) => { reports.push(message); }, sender: () => 'main' });
  const base = await mini(t, budget, (app) => {
    app.get('/flood', (req, res) => res.json({ ok: true }));
  });
  for (let i = 0; i < 20; i += 1) await fetch(`${base}/miss/${i}`);
  assert.equal(budget.openRoutes(), 20);

  await new Promise((resolve) => setTimeout(resolve, 2100));
  await fetch(`${base}/flood`);
  assert.equal(budget.openRoutes(), 1);

  await Promise.all(Array.from({ length: 31 }, () => fetch(`${base}/flood`).then((r) => r.text())));
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(reports.length, 1);

  await new Promise((resolve) => setTimeout(resolve, 2100));
  await Promise.all(Array.from({ length: 31 }, () => fetch(`${base}/flood`).then((r) => r.text())));
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(reports.length, 1, `桶回收了，报过的去重不跟着变：${reports.join('\n')}`);
});

test('事件流开 40 条不报，同一批次数换到普通路由就报', async (t) => {
  const { sent, ok, settle, openStream } = await boot(t);
  await Promise.all(Array.from({ length: 40 }, () => openStream()));
  await settle();
  assert.deepEqual(sent, [], bodyOf(sent));

  await Promise.all(Array.from({ length: 40 }, () => ok('GET', '/api/group/history?limit=10')));
  await settle();
  assert.equal(sent.length, 1, `普通路由同一批次数要报，事件流才不报：${bodyOf(sent)}`);
  assert.match(sent[0].msg, /GET \/api\/group\/history 在 2 秒里来了 31 次，门槛是 30 次/);
});

test('回包头是事件流的响应收了也不数，同一批次数换成普通回包就数', async (t) => {
  const reports = [];
  const budget = createRequestBudget({ report: (agent, message) => { reports.push(message); }, sender: () => 'main' });
  const base = await mini(t, budget, (app) => {
    app.get('/stream', (req, res) => {
      res.set('Content-Type', 'text/event-stream');
      res.end('data: 1\n\n');
    });
    app.get('/plain', (req, res) => res.json({ ok: true }));
  });

  await Promise.all(Array.from({ length: 40 }, () => fetch(`${base}/stream`).then((r) => r.text())));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(reports, [], reports.join('\n'));

  await Promise.all(Array.from({ length: 40 }, () => fetch(`${base}/plain`).then((r) => r.text())));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(reports.length, 1, reports.join('\n'));
  assert.match(reports[0], /GET \/plain 在 2 秒里来了 31 次/);
});

test('事件流开着也不挡别的路由回收过期桶', async (t) => {
  const reports = [];
  const budget = createRequestBudget({ report: (agent, message) => { reports.push(message); }, sender: () => 'main' });
  const base = await mini(t, budget, (app) => {
    app.get('/events', (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: 1\n\n');
    });
    app.get('/ok', (req, res) => res.json({ ok: true }));
  });
  const stream = http.get(`${base}/events`, (res) => res.resume());
  t.after(() => stream.destroy());
  await new Promise((resolve) => setTimeout(resolve, 100));

  for (let i = 0; i < 20; i += 1) await fetch(`${base}/miss/${i}`);
  await new Promise((resolve) => setTimeout(resolve, 2100));
  await fetch(`${base}/ok`);
  assert.equal(budget.openRoutes(), 1, '事件流那条不该拖住别的路由回收');
  assert.deepEqual(reports, []);
});

test('门槛撞边：正好 20 次不报，21 次报', async (t) => {
  const { sent, ok, makeThread, settle } = await boot(t);
  await makeThread('T0');
  sent.length = 0;

  await ok('POST', '/api/threads/T0/plan', { items: Array.from({ length: 7 }, (_, i) => `a${i}`) });
  await settle();
  assert.deepEqual(sent, [], `正好 20 次不该报：${bodyOf(sent)}`);
  assert.equal(20, PLAN_BASE_QUERIES + 7);

  await ok('POST', '/api/threads/T0/plan', { items: Array.from({ length: 8 }, (_, i) => `b${i}`) });
  await settle();
  assert.equal(sent.length, 1, bodyOf(sent));
  assert.match(sent[0].msg, /POST \/api\/threads\/:name\/plan 这一次查库 21 次/);
});

test('不在请求里的查库不进任何一次请求的计数', async (t) => {
  const { ctx, sent, ok, settle } = await boot(t);
  for (let i = 0; i < 25; i += 1) ctx.store.db.prepare('SELECT 1 AS one').get();
  await ok('GET', '/api/group/history?limit=10');
  await settle();
  assert.deepEqual(sent, [], `启动/定时任务里的查库不该算进请求：${bodyOf(sent)}`);
});

test('不是从源码跑的：两种告警都只记后台日志，不找窗口、不叫主 agent；从源码跑的同一批照旧报', async (t) => {
  for (const sourceRun of [true, false]) {
    const reports = [];
    const logs = [];
    let asked = 0;
    const budget = createRequestBudget({
      report: (agent, message) => { reports.push(message); },
      sender: () => { asked += 1; return 'main'; },
      logbook: { append: (entry) => { logs.push(entry); } },
      sourceRun,
    });
    const base = await mini(t, budget, (app) => {
      app.get('/busy', (req, res) => {
        for (let i = 0; i < 21; i += 1) countQuery();
        res.json({ ok: true });
      });
      app.get('/tight', (req, res) => res.json({ ok: true }));
    });
    for (let i = 0; i < 2; i += 1) await fetch(`${base}/busy`).then((r) => r.text());
    await Promise.all(Array.from({ length: 40 }, () => fetch(`${base}/tight`).then((r) => r.text())));
    await new Promise((resolve) => setTimeout(resolve, 150));
    const total = /GET \/busy 这一次查库 21 次、往家发请求 0 次，合计 21 次，门槛是 20 次/;
    const rate = /GET \/tight 在 2 秒里来了 31 次，门槛是 30 次/;
    if (sourceRun) {
      assert.equal(reports.length, 2, reports.join('\n'));
      assert.ok(reports.some((message) => total.test(message)), reports.join('\n'));
      assert.ok(reports.some((message) => rate.test(message)), reports.join('\n'));
      continue;
    }
    assert.deepEqual(reports, []);
    assert.equal(asked, 0);
    const budgetLogs = logs.filter((entry) => entry.kind !== 'slow-request');
    assert.equal(budgetLogs.length, 2, JSON.stringify(logs));
    for (const entry of budgetLogs) {
      assert.equal(entry.level, 'warn');
      assert.equal(entry.kind, 'request-budget');
    }
    assert.ok(budgetLogs.some((entry) => entry.text.startsWith('一次请求问得太多') && total.test(entry.text)), JSON.stringify(logs));
    assert.ok(budgetLogs.some((entry) => entry.text.startsWith('同一条路由来得太密') && rate.test(entry.text)), JSON.stringify(logs));
  }
});

test('不是从源码跑的、也没有日志本：告警照样不报、不抛', async (t) => {
  const reports = [];
  const budget = createRequestBudget({ report: (agent, message) => { reports.push(message); }, sender: () => 'main', sourceRun: false });
  const base = await mini(t, budget, (app) => {
    app.get('/busy', (req, res) => {
      for (let i = 0; i < 21; i += 1) countQuery();
      res.json({ ok: true });
    });
  });
  assert.equal(await fetch(`${base}/busy`).then((r) => r.status), 200);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(reports, []);
});

const listed = (n) => Array.from({ length: n }, (_, i) => i);

function capped(options = {}) {
  const reports = [];
  const logs = [];
  const budget = createRequestBudget({
    report: (agent, message) => { reports.push(message); },
    sender: () => 'main',
    logbook: { append: (entry) => { logs.push(entry); } },
    ...options,
  });
  return { reports, logs, budget };
}

test('登了上限的读接口：回 N 条不报，N+1 条报一次，再来一次不报', async (t) => {
  const cap = readCaps().get('/api/device-keys');
  assert.ok(cap > 0);
  const { reports, budget } = capped();
  const base = await mini(t, budget, (app) => {
    app.get('/api/device-keys', (req, res) => res.json({ devices: listed(Number(req.query.n)) }));
  });
  await fetch(`${base}/api/device-keys?n=${cap}`).then((r) => r.text());
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(reports, []);
  for (let i = 0; i < 2; i += 1) await fetch(`${base}/api/device-keys?n=${cap + 1}`).then((r) => r.text());
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(reports.length, 1, reports.join('\n'));
  assert.match(reports[0], new RegExp(`GET /api/device-keys 这一次回了 ${cap + 1} 条，src/lib/read-routes\\.tsv 登的上限是 ${cap} 条`));
});

test('回包是数组数长度；是对象数第一层里最长的那个数组', async (t) => {
  const projects = readCaps().get('/api/projects');
  const services = readCaps().get('/api/services');
  const { reports, budget } = capped();
  const base = await mini(t, budget, (app) => {
    app.get('/api/projects', (req, res) => res.json(listed(projects + 1)));
    app.get('/api/services', (req, res) => res.json({ platform: listed(3), services: listed(services + 2), nested: { deep: listed(services * 9) } }));
  });
  await fetch(`${base}/api/projects`).then((r) => r.text());
  await fetch(`${base}/api/services`).then((r) => r.text());
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(reports.length, 2, reports.join('\n'));
  assert.ok(reports.some((message) => message.includes(`GET /api/projects 这一次回了 ${projects + 1} 条`)), reports.join('\n'));
  assert.ok(reports.some((message) => message.includes(`GET /api/services 这一次回了 ${services + 2} 条`)), reports.join('\n'));
});

test('表里没登上限的路由、不是 GET 的，回多少都不报', async (t) => {
  const cap = readCaps().get('/api/device-keys');
  const { reports, budget } = capped();
  const base = await mini(t, budget, (app) => {
    app.get('/api/unlisted', (req, res) => res.json(listed(5000)));
    app.post('/api/device-keys', (req, res) => res.json({ devices: listed(cap + 1) }));
  });
  await fetch(`${base}/api/unlisted`).then((r) => r.text());
  await fetch(`${base}/api/device-keys`, { method: 'POST' }).then((r) => r.text());
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(reports, []);
});

test('不是从源码跑的：回多了只记日志，不报窗口', async (t) => {
  const cap = readCaps().get('/api/device-keys');
  const { reports, logs, budget } = capped({ sourceRun: false });
  const base = await mini(t, budget, (app) => {
    app.get('/api/device-keys', (req, res) => res.json({ devices: listed(cap + 1) }));
  });
  await fetch(`${base}/api/device-keys`).then((r) => r.text());
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(reports, []);
  const rows = logs.filter((entry) => entry.text.startsWith('读接口回多了'));
  assert.equal(rows.length, 1, JSON.stringify(logs));
  assert.equal(rows[0].kind, 'request-budget');
  assert.match(rows[0].text, new RegExp(`GET /api/device-keys 这一次回了 ${cap + 1} 条`));
});

test('满 1000 毫秒的请求记一行慢请求，不分方法、每次都记；999 毫秒不记；不报窗口', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const { reports, logs, budget } = capped();
  const base = await mini(t, budget, (app) => {
    app.get('/api/things/:id', (req, res) => {
      countQuery();
      t.mock.timers.tick(Number(req.query.ms));
      res.json({ ok: true });
    });
    app.post('/api/work', (req, res) => {
      t.mock.timers.tick(1500);
      res.status(202).json({ ok: true });
    });
  });
  await fetch(`${base}/api/things/1?ms=999`).then((r) => r.text());
  await fetch(`${base}/api/things/2?ms=1000`).then((r) => r.text());
  await fetch(`${base}/api/things/3?ms=1000`).then((r) => r.text());
  await fetch(`${base}/api/work`, { method: 'POST' }).then((r) => r.text());
  await new Promise((resolve) => setTimeout(resolve, 50));
  const slow = logs.filter((entry) => entry.kind === 'slow-request');
  assert.deepEqual(slow.map((entry) => [entry.level, entry.text]), [
    ['info', 'GET /api/things/:id 用了 1000 毫秒（回 200，查库 1 次、往家发请求 0 次）'],
    ['info', 'GET /api/things/:id 用了 1000 毫秒（回 200，查库 1 次、往家发请求 0 次）'],
    ['info', 'POST /api/work 用了 1500 毫秒（回 202，查库 0 次、往家发请求 0 次）'],
  ]);
  assert.deepEqual(reports, []);
});

test('对方等不及先断了：慢请求照记，注明对方先断了', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  let arrived;
  const reached = new Promise((resolve) => { arrived = resolve; });
  let logged;
  const written = new Promise((resolve) => { logged = resolve; });
  const budget = createRequestBudget({
    report: () => {}, sender: () => 'main',
    logbook: { append: (entry) => { if (entry.kind === 'slow-request') logged(entry); } },
  });
  const base = await mini(t, budget, (app) => {
    app.get('/api/hang', () => { t.mock.timers.tick(2500); arrived(); });
  });
  const aborter = new AbortController();
  const request = fetch(`${base}/api/hang`, { signal: aborter.signal }).catch(() => null);
  await reached;
  aborter.abort();
  await request;
  const entry = await Promise.race([written, new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error('对方断了 5 秒还没记到慢请求')), 5000).unref();
  })]);
  assert.equal(entry.text, 'GET /api/hang 用了 2500 毫秒（回 200，查库 0 次、往家发请求 0 次，对方先断了）');
});
