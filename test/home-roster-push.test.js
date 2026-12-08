const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const HomeBridge = require('../src/lib/HomeBridge');
const { LogBook } = require('../src/lib/logbook');

const token = 'home-roster-fixture-not-a-real-token';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, message = 'roster push condition did not settle') {
  for (let i = 0; i < 400; i++) { if (check()) return check(); await sleep(10); }
  assert.fail(typeof message === 'function' ? message() : message);
}
function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-roster-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function home(t) {
  const calls = [], streams = new Set(), trace = [];
  let ticks = 0;
  const mark = row => { row.at = ticks++; trace.push(row); };
  const fake = { calls, streams, presenceStatus: 200, rosterStatus: 200,
    rosterReply: { ok: true, accepted: 0, rejected: [] },
    threadsStatus: 200, threadsReply: [] };
  const server = http.createServer((req, res) => {
    if (req.url.includes('/events')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': connected\n\n');
      streams.add(res);
      res.on('close', () => streams.delete(res));
      return;
    }
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/group/roster') {
        const parsed = JSON.parse(body || '{}');
        calls.push({ path: req.url, body: parsed });
        mark({ kind: 'push', body: parsed });
        res.writeHead(fake.rosterStatus);
        res.end(JSON.stringify(fake.rosterReply));
      } else if (new URL(req.url, 'http://fixture').pathname === '/api/threads') {
        calls.push({ path: req.url });
        mark({ kind: 'read' });
        const names = new URL(req.url, 'http://fixture').searchParams.getAll('thread');
        const rows = Array.isArray(fake.threadsReply) ? fake.threadsReply : fake.threadsReply?.threads;
        const reply = Array.isArray(rows) ? { threads: rows.filter(row => names.includes(row.name || row.thread)) } : fake.threadsReply;
        const answer = () => { res.writeHead(fake.threadsStatus); res.end(JSON.stringify(reply)); };
        if (fake.threadsDelay) setTimeout(answer, fake.threadsDelay); else answer();
      } else if (req.url === '/api/agents/presence') {
        calls.push({ path: req.url });
        res.writeHead(fake.presenceStatus);
        res.end('{"ok":true}');
      } else if (req.url === '/api/dm/pending') res.end('{"pending":[]}');
      else if (req.url.startsWith('/api/group/history')) res.end('{"messages":[]}');
      else res.end('{"ok":true}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  fake.url = `http://127.0.0.1:${server.address().port}`;
  fake.mark = mark;
  fake.trace = trace;
  return fake;
}

async function fixture(t, fake, getWindows, { kind } = {}) {
  const dir = directory(t);
  const tokenFile = path.join(dir, 'token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  const logbook = new LogBook(dir);
  const append = logbook.append.bind(logbook);
  logbook.append = (entry, opts) => {
    fake.mark({ kind: 'log', level: entry?.level, text: entry?.text ?? '' });
    return append(entry, opts);
  };
  const bridge = new HomeBridge({
    config: { privateUrl: fake.url, publicUrl: fake.url, tokenFile, ...(kind ? { kind } : {}) },
    manager: Object.assign(new EventEmitter(), { list: getWindows, status: () => ({}) }),
    directory: dir, logbook,
    timing: { poll: 60, retry: 30, cap: 300, request: 2000, presence: 50 },
  });
  t.after(() => { bridge.destroy(); logbook.close(); });
  bridge.start();
  // No connected wait here: each test's own `until` states what it needs, and
  // an auth-failing roster means connected is a blink-narrow window.
  // 家桥每连上一条连接写一行「已连家」再推名册，所以那一行就是格子的起点；
  // 被重连打断的格子和新格子分开数，谁也不因为重连翻红（C-002）。
  const connections = () => {
    const out = [];
    for (const row of fake.trace) {
      if (row.kind === 'log' && row.text.startsWith('已连家')) { out.push({ pushes: [], reads: 0, logs: [] }); }
      const current = out[out.length - 1];
      if (!current) continue;
      if (row.kind === 'push') current.pushes.push(row.body);
      else if (row.kind === 'read') current.reads += 1;
      else current.logs.push(row.text);
    }
    return out;
  };
  const logsIn = (needle) => connections().map(c => c.logs.filter(text => text.includes(needle)).length);
  const afterChange = async (change, count, message) => {
    const at = connections().length - 1;
    const before = connections()[at];
    change();
    const seen = await until(() => {
      const conns = connections();
      const done = conns[at].pushes.length >= before.pushes.length + count;
      return (done || conns.length > at + 1) && { conn: conns[at], done };
    }, message);
    if (!seen.done) return null;
    return { pushes: seen.conn.pushes.slice(before.pushes.length), logs: seen.conn.logs.slice(before.logs.length),
      reads: seen.conn.reads };
  };
  return { bridge, logbook, tokenFile, dir, connections, logsIn, afterChange,
    pushes: () => fake.calls.filter(call => call.path === '/api/group/roster'),
    threadGets: () => fake.calls.filter(call => new URL(call.path, 'http://fixture').pathname === '/api/threads') };
}

test('roster reads only collected thread names in bounded batches and caches each name', async t => {
  const fake = await home(t);
  const names = Array.from({ length: 60 }, (_, index) => `线-${index}-${'名字'.repeat(12)}`);
  fake.threadsReply = names.map((thread, index) => ({ thread, status: index < 20 ? '完成' : '施工中' }));
  const windows = [mainWindow(), ...names.map((name, index) => ({ ...collectedSideWindow(), id: `collected-${index}`,
    homeIdentity: { id: `fixture-collected-${index}`, aliases: [] },
    side: { ...collectedSideWindow().side, parentThread: name } }))];
  const h = await fixture(t, fake, () => windows, { kind: 'mousecrew' });
  await until(() => h.pushes().some(call => call.body.entries.length === 41));
  const first = h.threadGets();
  assert.ok(first.length >= 2);
  const asked = first.flatMap(call => {
    assert.ok(Buffer.byteLength(call.path) <= 4000);
    const batch = new URL(call.path, fake.url).searchParams.getAll('thread');
    assert.ok(batch.length <= 50);
    return batch;
  });
  assert.deepEqual([...new Set(asked)].sort(), [...names].sort());
  assert.equal(asked.length, 60);
  await h.bridge.rosterPush.refresh();
  assert.equal(h.threadGets().length, first.length);
  assert.ok(h.pushes().at(-1).body.entries.every(entry => !entry.collected || names.indexOf(entry.thread) >= 20));
  fake.threadsReply.push({ thread: 'new-name', status: '施工中' });
  windows.push({ ...collectedSideWindow(), id: 'new-collected',
    homeIdentity: { id: 'fixture-new', aliases: [] }, side: { ...collectedSideWindow().side, parentThread: 'new-name' } });
  await h.bridge.rosterPush.refresh();
  assert.deepEqual(new URL(h.threadGets().at(-1).path, fake.url).searchParams.getAll('thread'), ['new-name']);
});

test('reset during a batch read does not refill the previous connection cache', async () => {
  const { RosterPusher } = require('../src/lib/home-roster-push');
  let finish;
  let started;
  const entered = new Promise(resolve => { started = resolve; });
  let reads = 0;
  const pushes = [];
  const controller = {};
  const pusher = new RosterPusher({ get: async () => {
    reads += 1;
    if (reads === 1) { started(); return new Promise(resolve => { finish = resolve; }); }
    return { threads: [] };
  }, request: async (_method, _path, body) => { pushes.push(body); return {}; },
  isCurrent: () => true, say: () => {}, authError: () => false });
  const rows = [{ id: 'main', collected: false }, { id: 'side', collected: true, thread: 'line' }];
  const first = pusher.push(controller, [], () => rows);
  await entered;
  pusher.reset();
  finish({ threads: [{ name: 'line', status: 'building' }] });
  await first;
  await pusher.push(controller, [], () => rows, { refresh: true });
  assert.equal(reads, 2);
  assert.deepEqual(pushes.at(-1).entries.map(row => row.id), ['main']);
});

const mainWindow = () => ({ id: 'w-main', workspace: 'seat', transport: 'local', displayName: '梅',
  homeIdentity: { id: 'fixture-mouse', aliases: ['梅'] },
  workspaceIdentity: { id: 'fixture-mouse', aliases: ['梅'] } });
const sideWindow = () => ({ id: 'w-side', workspace: 'seat', transport: 'local', displayName: '梅 · 线一',
  homeIdentity: { id: 'fixture-mouse-s12345678', aliases: ['梅 · 线一'] },
  workspaceIdentity: { id: 'fixture-mouse', aliases: ['梅'] },
  side: { parent: 'w-main', branch: '梅 · 线一', parentThread: '线一', collected: false } });
const collectedSideWindow = () => ({ ...sideWindow(), id: 'w-coll',
  homeIdentity: { id: 'fixture-mouse-s87654321', aliases: ['梅 · 线一'] },
  side: { parent: 'w-main', branch: '梅 · 线一', parentThread: '线一', collected: true } });
const openThread = { thread: '线一', status: '进行中' };

test('the bridge pushes the roster on connect — once, in entries shape, without window ids', async t => {
  const fake = await home(t);
  const h = await fixture(t, fake, () => [mainWindow(), sideWindow()]);
  await until(() => h.pushes().length >= 1);
  assert.equal(h.pushes().length, 1);
  assert.deepEqual(h.pushes()[0].body, { entries: [
    { id: 'fixture-mouse', name: '梅', kind: 'main', mouse: 'fixture-mouse', thread: null, collected: false,
      mouseName: 'fixture-mouse', mouseAliases: ['梅'] },
    { id: 'fixture-mouse-s12345678', name: '梅 · 线一', kind: 'side', mouse: 'fixture-mouse',
      thread: '线一', collected: false, mouseName: 'fixture-mouse', mouseAliases: ['梅'] },
  ] }, 'the push body strips the local-only window field');
});

test('an unchanged roster is not repushed on later ticks; a changed name pushes again', async t => {
  const fake = await home(t);
  let windows = [mainWindow()];
  const h = await fixture(t, fake, () => windows);
  await until(() => h.pushes().length === 1);
  await sleep(160); // several presence ticks at 50ms
  assert.equal(h.pushes().length, 1, 'identical roster never repushes');
  windows = [{ ...mainWindow(), displayName: '梅改' }];
  await until(() => h.pushes().length === 2);
  assert.equal(h.pushes()[1].body.entries[0].name, '梅改');
});

test('a failed push warns once per failure streak and retries on the next tick', async t => {
  const fake = await home(t);
  fake.rosterStatus = 503;
  const h = await fixture(t, fake, () => [mainWindow()]);
  await until(() => h.pushes().length >= 3, 'the push retries every tick until it succeeds');
  await until(() => h.logsIn('名册上报失败').some(count => count > 0), 'the push starts failing');
  await until(() => h.connections().some(conn => conn.pushes.length >= 2),
    '同一条连接上要连推几次才看得出只响一声');
  assert.ok(h.logsIn('名册上报失败').every(count => count <= 1), '一条连接里的连推失败只响一声');
  const warned = h.logbook.query({ q: '名册上报失败' }).entries.length;
  fake.rosterStatus = 200;
  await until(() => fake.calls.some(call => call.path === '/api/group/roster'
    && call.body.entries?.length === 1 && h.pushes().length >= 4));
  assert.equal(h.logbook.query({ q: '名册上报失败' }).entries.length, warned, 'a recovered push adds no warn');
});

test('a failing presence report does not skip the roster push', async t => {
  const fake = await home(t);
  fake.presenceStatus = 503;
  const h = await fixture(t, fake, () => [mainWindow()]);
  await until(() => fake.calls.filter(call => call.path === '/api/agents/presence').length >= 2
    && h.pushes().length >= 1);
  assert.equal(h.bridge.status().connected, true, 'a presence 503 is a plain warn, not a disconnect');
  assert.equal(h.bridge.status().error, null);
});

test('a roster 401 follows the auth path: disconnected, capped retry, reconnect', async t => {
  const fake = await home(t);
  fake.rosterStatus = 401;
  const h = await fixture(t, fake, () => [mainWindow()]);
  await until(() => h.pushes().length >= 1);
  await until(() => h.bridge.status().error === 'unauthorized');
  assert.equal(h.bridge.status().connected, false);
  assert.equal(h.bridge.status().retryMs, 300, 'auth failure takes the capped retry, not the backoff ladder');
  fake.rosterStatus = 200;
  await until(() => h.bridge.status().connected && h.pushes().length >= 2,
    'reconnect pushes the roster again once auth is back');
});

test('an unreadable token file takes the same auth path as a roster 401', async t => {
  const fake = await home(t);
  const h = await fixture(t, fake, () => [mainWindow()]);
  await until(() => h.pushes().length === 1);
  fs.rmSync(h.tokenFile);
  await until(() => h.bridge.status().error === 'token_unreadable'
    && h.bridge.status().retryMs === 300);
});

test('a not-yet-deployed roster endpoint (404) is a retryable failure, never fatal', async t => {
  const fake = await home(t);
  fake.rosterStatus = 404;
  const h = await fixture(t, fake, () => [mainWindow()]);
  await until(() => h.pushes().length >= 2);
  assert.equal(h.bridge.status().connected, true, 'receiving keeps working while the push 404s');
  assert.equal(h.bridge.status().error, null);
  await until(() => h.logbook.query({ q: '名册上报失败' }).entries.length === 1);
});

test('server-side rejected rows surface as one warn carrying only id and reason', async t => {
  const fake = await home(t);
  fake.rosterReply = { ok: true, accepted: 1,
    rejected: [{ id: 'bad-id', reason: 'bad_id_shape', extra: token },
      { id: 'worse-id', reason: 'bad_id_shape' }] };
  const h = await fixture(t, fake, () => [mainWindow()]);
  await until(() => h.pushes().length === 1);
  const refused = () => h.logbook.query({ q: '名册上报被拒' }).entries;
  await until(() => refused().length >= 1);
  assert.ok(h.logsIn('名册上报被拒').every(count => count <= 1),
    'one reply, however many rows it rejects, warns once per connection');
  const text = refused()[0].text;
  assert.ok(text.includes('2 条'), 'the warn says how many rows were dropped');
  assert.ok(text.includes('bad-id') && text.includes('bad_id_shape'));
  assert.ok(text.includes('worse-id'), 'every rejected row rides that one warn');
  assert.ok(!text.includes(token));
});

test('an empty roster still pushes — the replacement has to empty the server copy', async t => {
  const fake = await home(t);
  const h = await fixture(t, fake, () => []);
  await until(() => h.pushes().length === 1);
  assert.deepEqual(h.pushes()[0].body, { entries: [] });
});

test('a reconnect pushes the roster again — the server copy dies with its restart', async t => {
  const fake = await home(t);
  const h = await fixture(t, fake, () => [mainWindow()]);
  await until(() => h.pushes().length === 1);
  // sever every stream; the bridge reconnects on its own
  for (const res of [...fake.streams]) res.end();
  await until(() => h.pushes().length >= 2);
});

test('mousecrew 家：名册上报带本机编号（数据目录里的 machine-id）；external 时 body 逐字照旧', async t => {
  const fake = await home(t);
  const h = await fixture(t, fake, () => [mainWindow()], { kind: 'mousecrew' });
  await until(() => h.pushes().length === 1);
  const device = fs.readFileSync(path.join(h.dir, 'machine-id'), 'utf8').trim();
  assert.equal(h.pushes()[0].body.device, device, 'body 带 device = 本机编号');
  assert.equal(h.pushes()[0].body.entries.length, 1);

  const fake2 = await home(t);
  const h2 = await fixture(t, fake2, () => [mainWindow()]);
  await until(() => h2.pushes().length === 1);
  assert.ok(!Object.hasOwn(h2.pushes()[0].body, 'device'), '不写 kind 就没有 device 字段');
});

test('名册上报被拒那一行日志带上撞的是谁（clash）', async t => {
  const fake = await home(t);
  fake.rosterReply = { ok: true, accepted: 0,
    rejected: [{ id: 'fixture-mouse', reason: 'taken', clash: '本机同名窗' }] };
  const h = await fixture(t, fake, () => [mainWindow()]);
  await until(() => h.logbook.query({ q: '名册上报被拒' }).entries.length === 1);
  const text = h.logbook.query({ q: '名册上报被拒' }).entries[0].text;
  assert.ok(text.includes('本机同名窗'), '日志里看得见撞上的名字');
  assert.ok(!text.includes(token));
});

test('a collected side is pushed only while its thread is open at home', async t => {
  const fake = await home(t);
  fake.threadsReply = { threads: [openThread] };
  const h = await fixture(t, fake, () => [mainWindow(), collectedSideWindow()]);
  await until(() => h.pushes().length === 1);
  const pushed = h.pushes()[0].body.entries;
  assert.equal(pushed.length, 2, 'main + collected side while the thread is open');
  assert.equal(pushed[1].collected, true, 'the kept side row still carries collected: true');
  const [picking] = h.connections().filter(conn => conn.pushes.length > 0);
  assert.equal(picking.reads, 1, 'one thread read feeds the pick');
});

test('a collected side is dropped when its thread finished, archived, or is unknown', async t => {
  const fake = await home(t);
  fake.threadsReply = { threads: [{ thread: '线一', status: '完成' }] };
  const h = await fixture(t, fake, () => [mainWindow(), collectedSideWindow()]);
  await until(() => h.pushes().length === 1);
  assert.deepEqual(h.pushes()[0].body.entries.map(row => row.id), ['fixture-mouse']);
});

test('an unreadable thread list drops every collected side but never the rest', async t => {
  const fake = await home(t);
  fake.threadsStatus = 503;
  fake.threadsReply = { error: 'down' };
  const h = await fixture(t, fake, () => [mainWindow(), sideWindow(), collectedSideWindow()]);
  await until(() => h.pushes().length === 1);
  assert.deepEqual(h.pushes()[0].body.entries.map(row => row.id),
    ['fixture-mouse', 'fixture-mouse-s12345678'],
    'main + uncollected side still push; the collected side is dropped');
});

test('no thread read happens at all while nothing is collected', async t => {
  const fake = await home(t);
  const h = await fixture(t, fake, () => [mainWindow(), sideWindow()]);
  await until(() => h.pushes().length === 1);
  await sleep(80);
  assert.equal(h.threadGets().length, 0, 'plain rosters never pay for the thread read');
});

test('the thread list is cached: a second push within a minute reads once', async t => {
  const fake = await home(t);
  fake.threadsReply = { threads: [openThread] };
  let windows = [mainWindow(), collectedSideWindow()];
  const h = await fixture(t, fake, () => windows);
  for (let round = 1; ; round++) {
    await until(() => h.connections().at(-1)?.pushes.length >= 1, '连上家却没推名册');
    const added = `fixture-mouse-s1111111${round}`;
    const after = await h.afterChange(() => {
      windows = [...windows, { ...sideWindow(), id: `w-side${round + 1}`, homeIdentity: { id: added, aliases: [] } }];
    }, 1, '名册变了却没等到同一条连接上的下一次推送：缓存没机会验');
    if (after) {
      assert.ok(after.pushes[0].entries.some(row => row.id === added), 'the heartbeat repushed the changed roster');
      assert.equal(after.reads, 1, 'two different pushes on one connection share one thread read');
      return;
    }
    assert.ok(round < 3, '一直在重连，没机会证缓存');
  }
});

test('a 400 with an upstream reason warns once with it; a changed reason warns again', async t => {
  const fake = await home(t);
  const reasons = ['invalid_roster: 最多 200 条', 'invalid_roster: entries 要是数组'];
  fake.rosterStatus = 400;
  fake.rosterReply = { error: reasons[0] };
  const h = await fixture(t, fake, () => [mainWindow()]);
  const warned = logs => logs.filter(text => text.includes('名册上报失败'));
  const handled = 3;
  const steady = await until(() => h.connections().find(conn => conn.pushes.length >= handled + 1),
    () => (h.connections().length > 1 ? '一直在重连，没有哪条连接处理完三推（下一推发出才算上一推的回包处理完）'
      : '推送失败以后同一条连接上没等到重推') + '：没机会证同一理由只报一次');
  const [warn, ...repeated] = warned(steady.logs);
  assert.ok(warn?.includes(reasons[0]), 'warn carries the upstream reason');
  assert.ok(warn.includes('1 条'), 'warn carries the pushed count');
  assert.deepEqual(repeated, [], 'the same reason warns once per connection');
  for (let round = 1; ; round++) {
    const [served, next] = round % 2 ? reasons : [...reasons].reverse();
    await until(() => warned(h.connections().at(-1)?.logs ?? []).some(text => text.includes(served)),
      '连上家以后没报当前这个失败理由');
    const after = await h.afterChange(() => { fake.rosterReply = { error: next }; }, handled + 1,
      '换了理由却没等到同一条连接上处理完三推（下一推发出才算上一推的回包处理完）');
    if (after) {
      const changed = warned(after.logs);
      assert.equal(changed.length, 1, 'the changed reason warns once on the connection that saw it change');
      assert.ok(changed[0].includes(next), 'a different reason warns again');
      return;
    }
    assert.ok(round < 3, '一直在重连，没机会证换了理由再报');
  }
});

test('concurrent pushes share the in-flight thread read — one GET, not two', async t => {
  const fake = await home(t);
  fake.threadsReply = { threads: [openThread] };
  fake.threadsDelay = 80; // over the 50ms presence tick, so the read is still in flight
  let windows = [mainWindow(), collectedSideWindow()];
  // roster:local is wired only for the mousecrew kind — without it the emit
  // below would reach zero listeners and stay green.
  const h = await fixture(t, fake, () => windows, { kind: 'mousecrew' });
  await until(() => h.threadGets().length === 1, 'the presence push started the thread read');
  // The overlapping trigger must see a different roster, or its push would end
  // at the fingerprint check without POSTing and stay invisible to the count.
  windows = [...windows, sideWindow()];
  assert.equal(h.bridge.manager.listenerCount('roster:local'), 1,
    'the emit below must actually reach the bridge');
  h.bridge.manager.emit('roster:local');
  // Presence ticks keep firing during the read, so extra POSTs may land too;
  // what matters is the 3-entry push arrives after only one GET.
  await until(() => h.pushes().some(call => call.body.entries.length === 3),
    'the overlapping push also lands');
  const [overlap] = h.connections().filter(conn => conn.pushes.some(push => push.entries.length === 3));
  assert.equal(overlap.reads, 1, 'every overlapping push awaited the same read');
});
