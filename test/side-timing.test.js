// 叫回一扇收着的副窗，从收下那句话到进程起来每一站都落进 server-log。
// 这里走的是生产装配（HomeDelivery → side-dispatch → 排队 → 开窗 → 接回 → 递话），
// 家是本机真 HTTP 假家（127.0.0.1 随机端口：能真回 500，也能真在回话半途掐断连接），
// 只有窗口那头的进程是假的：头一回起来要半秒左右，之后再起 50ms。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createRosterStore } = require('../src/lib/roster-store');
const { createSideWindows } = require('../src/lib/side-window');
const { createWindowOpening } = require('../src/lib/window-opening');
const { createSideQueue } = require('../src/lib/side-queue');
const { createSideDispatch } = require('../src/lib/side-dispatch');
const { createSideTiming, toLogLines } = require('../src/lib/side-timing');
const HomeThreadProtocol = require('../src/lib/HomeThreadProtocol');
const HomeDmSent = require('../src/lib/HomeDmSent');
const HomeDelivery = require('../src/lib/HomeDelivery');
const { open } = require('../src/db');
const { ensure } = require('../src/lib/schema-metadata');
require('./clean-caller-env');

const THREAD = '侧栏项目';
const BRANCH = '鼠鼠 · 侧栏项目';
// 审查时那条长口子：编码以后 412 字，解码以后回到一个正常长度的线名。
const LONG_THREAD = '小机 · 壳子 · 侧栏「项目」tab · ' + '项'.repeat(30);
const ORDER_ROW = { id: 'ORD-7', status: 'in_progress', title: '叫回收着的副窗要一分钟' };

const PARENT = {
  id: 'main', displayName: '鼠鼠', workspace: 'ws', transport: 'local', runner: 'pi',
  permissions: 'never', localMcp: false, kimiCu: false, model: 'gpt-5', effort: 'high',
  contextLimit: 150_000, autoCompact: true, autoWash: { enabled: false }, idleTimeoutMs: 0,
  homeIdentity: { id: 'mouse-a', aliases: [] }, workspaceIdentity: { id: 'mouse-a', aliases: [] },
};
const SIDE = {
  id: 'side-1', displayName: BRANCH, workspace: 'ws', transport: 'local', runner: 'pi',
  permissions: 'never', localMcp: false, kimiCu: false, model: 'gpt-5', effort: 'high',
  contextLimit: 150_000, autoCompact: true, autoWash: { enabled: false }, idleTimeoutMs: 0,
  homeIdentity: { id: 'mouse-a-s2', aliases: [] }, workspaceIdentity: { id: 'mouse-a', aliases: [] },
  side: { parent: 'main', branch: BRANCH, parentThread: THREAD, collected: true, resume: 'fresh' },
};
const WORKSPACES = [{ id: 'ws', displayName: '鼠鼠', workDir: '/tmp/ws',
  homeIdentity: { id: 'mouse-a', aliases: [] } }];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, label = '叫回没走完') {
  for (let i = 0; i < 4000; i++) {
    if (check()) return;
    await sleep(5);
  }
  assert.fail(label);
}

// 本机真 HTTP 假家。两家（mousecrew / 外面那种家）只差行里叫 name 还是 thread、分支筛
// kind=branch 还是 kind=分支、写 holder 的 body 形状。delays 按口子慢回；failures 里
// 写 '500' 是真回一个 500，写 'cut' 是头写完、身写一半就掐断连接（各只来一次）。
function fakeHome({ kind = 'mousecrew', delays = {}, mainOrders = [ORDER_ROW], failures = {} } = {}) {
  const protocol = new HomeThreadProtocol(kind);
  const nameKey = kind === 'mousecrew' ? 'name' : 'thread';
  const kindOf = kind === 'mousecrew' ? { main: 'main', branch: 'branch' } : { main: '主线', branch: '分支' };
  const requests = [];
  const answer = {
    main: () => ({ [nameKey]: THREAD, kind: kindOf.main, owner: 'mouse-a', status: 'building',
      project: 'mousecrew', plan: [], log: [], ...(mainOrders ? { orders: mainOrders } : {}) }),
    branch: () => ({ [nameKey]: BRANCH, kind: kindOf.branch, parent: THREAD, owner: 'mouse-a',
      status: 'building', holder: BRANCH, plan: [], log: [] }),
    branchQuery: () => ({ threads: [answer.branch()] }),
    orders: () => ({ orders: [ORDER_ROW] }),
    holder: () => ({ ok: true }),
  };
  const slotOf = (method, endpoint) => {
    if (method === 'patch') return 'holder';
    if (endpoint === `/api/orders?brief=1&thread=${encodeURIComponent(THREAD)}`) return 'orders';
    if (endpoint.startsWith('/api/threads?parent=')) return 'branchQuery';
    if (!endpoint.startsWith('/api/threads/')) return null;
    const name = decodeURIComponent(new URL(endpoint, 'http://fixture').pathname.slice('/api/threads/'.length));
    if (name === THREAD) return 'main';
    if (name === BRANCH) return 'branch';
    return null;
  };
  const server = http.createServer(async (req, res) => {
    const endpoint = req.url;
    const slot = slotOf(req.method.toLowerCase(), endpoint);
    requests.push({ method: req.method.toLowerCase(), endpoint, slot });
    req.resume();
    const reply = (status, body) => {
      const payload = body === null ? '' : JSON.stringify(body);
      res.writeHead(status, { 'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload) });
      res.end(payload);
    };
    if (!slot) return reply(404, { error: 'not found' });
    const delay = delays[slot] ?? 0;
    if (delay) await sleep(delay);
    const failure = failures[slot];
    if (failure) {
      delete failures[slot];
      if (failure === 'cut') {
        // 真半途断开：头写了、身写一半就掐。
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '400' });
        res.write('{"name":');
        return res.socket.destroy();
      }
      return reply(500, { error: 'boom' });
    }
    return reply(200, answer[slot]());
  });
  const ready = new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve) => server.close(resolve));
  function requestData(method, endpoint, body) {
    return ready.then(() => new Promise((resolve, reject) => {
      const payload = body === undefined ? null : JSON.stringify(body);
      const req = http.request({
        host: '127.0.0.1', port: server.address().port, path: endpoint,
        method: method.toUpperCase(), agent: false,
        headers: payload === null ? {} : { 'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload) },
      }, (res) => {
        const chunks = [];
        let broken = false;
        const fail = () => {
          if (broken) return;
          broken = true;
          reject(Object.assign(new Error('disconnected'), { code: 'disconnected' }));
        };
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('aborted', fail);
        res.on('error', fail);
        res.on('end', () => {
          if (broken) return;
          if (res.statusCode >= 400) {
            reject(Object.assign(new Error(`http_${res.statusCode}`), { code: `http_${res.statusCode}` }));
            return;
          }
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch { fail(); }
        });
      });
      req.on('error', () => reject(Object.assign(new Error('disconnected'), { code: 'disconnected' })));
      if (payload !== null) req.write(payload);
      req.end();
    }));
  }
  return { kind, ready, close, requestData, requests, answer, protocol, slotOf };
}

async function rig(t, options = {}) {
  const home = options.home || fakeHome();
  await home.ready;
  t.after(() => home.close());
  const timeoutMs = options.timeoutMs ?? 5_000;
  const side = options.side || SIDE;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-timing-'));
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces: WORKSPACES, agents: [PARENT, side] }, null, 2));

  const store = open(path.join(dir, 'test.db'));
  t.after(() => store.close());
  ensure(store.db);

  const registry = new Map([[PARENT.id, { ...PARENT }], [side.id, { ...side }]]);
  const sent = [];
  const started = [];
  const status = {};
  for (const row of [PARENT, side]) status[row.id] = { state: 'stopped', queueLength: 0, runner: 'pi' };
  const manager = Object.assign(new EventEmitter(), {
    get: (id) => registry.get(id) || null,
    list: () => [...registry.values()],
    add: (cfg) => (registry.has(cfg.id) ? false : (registry.set(cfg.id, cfg), true)),
    rename: (id, cfg) => (registry.has(id) ? (registry.set(id, cfg), true) : false),
    runtime: () => null,
    status: () => status,
    prepareOrderResume() {},
    recordOrder() {},
    sendBackgroundMessage(id, message, opts) {
      sent.push({ id, message, opts, at: Date.now() });
      started.push(id);
      // 窗口那头的进程是假的：头一回起来约半秒，之后再起 50ms；起来了这一发才算交出去。
      const first = started.filter((row) => row === id).length === 1;
      return new Promise((resolve) => {
        setTimeout(() => { opts?.onStart?.(); resolve({ text: '' }); }, first ? 500 : 50);
      });
    },
  });

  const rosterStore = createRosterStore({ manager, identity: { replace() {} }, workspace: { refresh() {} },
    config: { workspaces: WORKSPACES.map((row) => (options.sideLimit === undefined ? { ...row }
      : { ...row, sideLimit: options.sideLimit })) }, roster: [PARENT, side], agentsFile });

  const lines = [];
  const timing = createSideTiming({ write: (line) => {
    for (const text of toLogLines(line)) lines.push(JSON.parse(text));
  } });
  const homeBridge = { requestData: home.requestData, threadProtocol: home.protocol };
  const sides = createSideWindows({ manager, rosterStore, store, homeBridge, timing });
  const openings = createWindowOpening({ manager, rosterStore, sides, homeBridge, validateConfig: () => null });
  let queue = null;
  queue = createSideQueue({ sides, openings, threads: sides.threads, rosterStore, say: () => {},
    failMessage: (message, failure) => dispatch?.failMessage(message, failure) });
  openings.setQueue(queue);
  let dispatch = null;
  dispatch = createSideDispatch({ openings, rosterStore, homeBridge, threads: sides.threads, queue,
    say: () => {}, timing, timeoutMs, wait: async () => {} });
  const startDelivery = () => {
    const made = new HomeDelivery({ manager, directory: dir, kind: 'mousecrew', connected: () => true,
      get: async () => ({}), post: async () => ({}), download: async () => Buffer.from(''),
      say: () => {}, dmSent: new HomeDmSent(dir, () => {}), timing });
    made.sideRouter = dispatch;
    made.start();
    t.after(() => made.destroy());
    return made;
  };
  const delivery = startDelivery();
  // 重开 App：待递从盘上重读，名册行是从文件读回来的新对象（内存里挂在旧对象上的都不在了）。
  const restart = (previous) => {
    previous.destroy();
    for (const [id, cfg] of registry) registry.set(id, JSON.parse(JSON.stringify(cfg)));
    return startDelivery();
  };
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { delivery, restart, dispatch, sides, openings, queue, rosterStore, manager, lines, sent, home, dir };
}

function wakeRecord(windowId, fingerprint = 'fp-824') {
  return { kind: 'group', windowTargets: [windowId], mouseTargets: [], fingerprint,
    receivedAt: new Date().toISOString(),
    message: { sender: 'human', content: '回来吧', room: 'group-dev', role: null, attachments: [],
      orderRef: null, displayName: null, ts: null, homeMessageId: null, target: SIDE.homeIdentity.id } };
}

function tickUntil(delivery, check, label) {
  const timer = setInterval(() => delivery.tick(), 20);
  return until(check, label).finally(() => clearInterval(timer));
}

// 一趟的点装不进一行 logbook 就切成几段，按 target + attempt + phase + part 拼回去。
function joined(lines, phase) {
  const parts = lines.filter((line) => line.phase === phase).sort((a, b) => (a.part || 1) - (b.part || 1));
  if (!parts.length) return null;
  assert.equal(parts.length, parts[0].parts || 1, '分段是齐的');
  return { ...parts[0], steps: parts.flatMap((part) => part.steps) };
}

test('一趟叫回落两行：分窗那行和进程起来那行，按 target + fingerprint 对得上', async (t) => {
  const { delivery, lines, sent, home } = await rig(t);
  delivery.receive(wakeRecord('side-1'));
  await tickUntil(delivery, () => lines.some((line) => line.phase === 'process') && sent.length === 2);

  const route = joined(lines, 'route');
  const process = joined(lines, 'process');
  assert.ok(route && process, '两行都在：分窗落定 + 进程起来');
  assert.ok(lines.filter((line) => line.phase === 'route').every((line) => line.totalMs === route.totalMs),
    '分开的那几段带同一趟的 totalMs');
  for (const line of [route, process]) {
    assert.equal(line.target, 'side-1');
    assert.equal(line.fingerprint, 'fp-824');
    assert.equal(line.attempt, 1);
    assert.ok(Number.isFinite(line.totalMs) && line.totalMs >= 0, 'totalMs 从收下算起');
  }
  assert.equal(route.result, 'window');
  assert.ok(process.totalMs >= route.totalMs, '进程起来那一行不会比分窗那行早');

  const steps = [...route.steps, ...process.steps];
  // 每一站都是带名字的对象，不是按位置排的数组
  for (const row of steps) {
    assert.equal(typeof row, 'object');
    assert.equal(typeof row.step, 'string');
    assert.ok(Number.isFinite(row.atMs), `${row.step}：进站那一刻在`);
    // 一下就没有的事（写进待递这类）只记落在哪一刻，ms 为 null 是它本来的意思。
    assert.ok(Number.isFinite(row.ms) || row.ms === null, `${row.step}：ms 有值或 null`);
  }
  const names = steps.map((row) => row.step);
  for (const name of ['divert_wait', 'main_thread_read', 'branch_lookup', 'capacity', 'briefing',
    'branch_read', 'commit_side', 'new_session', 'handoff_read', 'holder',
    'pending_write', 'wait_tick', 'render', 'send']) {
    assert.ok(names.includes(name), `站「${name}」要在点里`);
  }
  assert.ok(!names.includes('orders_read'), '主线行带着这条线的单：不再整份拉全部工单');

  // 读家那几下：口子（解码后的）、回话字节、成没成都对得上
  const step = (name) => steps.find((row) => row.step === name);
  const branchStep = step('branch_read');
  assert.equal(branchStep.read, `/api/threads/${BRANCH}`, 'read 写的是解码后的线名');
  assert.equal(branchStep.bytes, Buffer.byteLength(JSON.stringify(home.answer.branch())), '字节是回话的');
  assert.equal(branchStep.ok, true);
  assert.ok(home.requests.some((row) => row.slot === 'branchQuery'), '找分支走的是按主线筛那个口子');
  const mainStep = step('main_thread_read');
  assert.equal(mainStep.read, `/api/threads/${THREAD}`);
  assert.equal(mainStep.ok, true);
  assert.equal(step('commit_side').ms >= 0, true, '名册落盘这一站自己计时');
  const holderStep = step('holder');
  assert.equal(holderStep.read, `/api/threads/${BRANCH}`);
  assert.equal(holderStep.ok, true);
  assert.equal(holderStep.bytes, Buffer.byteLength(JSON.stringify(home.answer.holder())),
    'holder 的字节是 PATCH 回话的，不是请求体的');
  assert.ok(home.requests.some((row) => row.method === 'patch'
    && decodeURIComponent(row.endpoint) === holderStep.read), 'PATCH 打的就是这一站记的口子');

  // 新会话接回：开场自己一轮（这条线上的单照列），叫回它的那句话排在后面另起一轮
  const opening = sent[0].message;
  assert.equal(sent[0].opts.caller, 'side-window');
  assert.ok(opening.includes(BRANCH), '开场里有这条线');
  assert.ok(opening.includes('ORD-7'), '开场里列着这条线上的单');
  assert.ok(!opening.includes('回来吧'), '叫回它的那句话不拼进开场');
  assert.equal(sent[1].opts.caller, 'group:bridge');
  assert.ok(sent[1].message.includes('回来吧'), '叫回它的那句话自成下一轮');
});

test('同一条路走外面那种家：口子和 holder 的形状都按它来', async (t) => {
  const home = fakeHome({ kind: 'external' });
  const { delivery, lines, sent, home: used } = await rig(t, { home });
  delivery.receive(wakeRecord('side-1', 'fp-external'));
  await tickUntil(delivery, () => lines.some((line) => line.phase === 'process') && sent.length === 2);
  const route = joined(lines, 'route');
  assert.equal(route.result, 'window');
  const steps = [...route.steps, ...joined(lines, 'process').steps];
  const branchStep = steps.find((row) => row.step === 'branch_read');
  assert.equal(branchStep.read, `/api/threads/${BRANCH}?paged=1`);
  assert.equal(branchStep.ok, true);
  assert.ok(used.requests.some((row) => row.slot === 'branchQuery'
    && row.endpoint === used.protocol.branchQuery(THREAD, 'mouse-a')), '分支筛用的是外面那种家那一种 kind');
  assert.ok(steps.some((row) => row.step === 'holder' && row.ok === true));
  assert.ok(sent[0].message.includes('ORD-7'), '开场照样列这条线上的单');
});

test('名册落盘那一步真慢，commit_side 这一站就跟着慢（在操作前后计时，不是完了才起站）', async (t) => {
  const { delivery, lines, manager } = await rig(t);
  const rename = manager.rename;
  let actual = 0;
  manager.rename = (...args) => {
    const began = performance.now();
    while (performance.now() - began < 75) { /* 假的慢：真跑接回时这一步是落盘 + 换活的那一份 */ }
    const out = rename(...args);
    actual += performance.now() - began;
    return out;
  };
  delivery.receive(wakeRecord('side-1', 'fp-commit'));
  await tickUntil(delivery, () => lines.some((line) => line.phase === 'process'));
  const step = lines.flatMap((line) => line.steps).find((row) => row.step === 'commit_side');
  assert.ok(actual >= 75, 'selects 真的被调到了');
  assert.ok(step.ms >= 70, `这一站量的是它自己用的时间：报 ${step.ms}ms`);
});

test('主线行不带单：退回去家里按线问这条线的单，点里留着 orders_read', async (t) => {
  const home = fakeHome({ mainOrders: null, delays: { orders: 40 } });
  const { delivery, lines } = await rig(t, { home });
  delivery.receive(wakeRecord('side-1', 'fp-no-orders'));
  await tickUntil(delivery, () => lines.some((line) => line.phase === 'process'));
  const steps = lines.flatMap((line) => line.steps);
  const ordersStep = steps.find((row) => row.step === 'orders_read');
  assert.ok(ordersStep, '老路要留下 orders_read 这一站');
  assert.equal(ordersStep.read, `/api/orders?brief=1&thread=${THREAD}`);
  assert.equal(ordersStep.bytes, Buffer.byteLength(JSON.stringify({ orders: [ORDER_ROW] })));
  assert.equal(ordersStep.ok, true);
  assert.ok(ordersStep.ms >= 20, '读这一下花了多久也看得见');
});

test('读家真回 500：那一点落 ok:false，接回照退路走完', async (t) => {
  const home = fakeHome({ failures: { branch: '500' } });
  const { delivery, lines } = await rig(t, { home });
  delivery.receive(wakeRecord('side-1', 'fp-fail'));
  await tickUntil(delivery, () => lines.some((line) => line.phase === 'process'));
  const failed = lines.flatMap((line) => line.steps).find((row) => row.step === 'branch_read');
  assert.equal(failed.ok, false, '失败也报一声');
  assert.equal(failed.bytes, null, '没读到回话就没有字节');
  assert.ok(lines.some((line) => line.phase === 'process'), '读不到分支行也接回、也递进去');
});

test('回话半途断开：holder 那一点落 ok:false，接回照退路走完', async (t) => {
  const home = fakeHome({ failures: { holder: 'cut' } });
  const { delivery, lines, sent } = await rig(t, { home });
  delivery.receive(wakeRecord('side-1', 'fp-cut'));
  await tickUntil(delivery, () => lines.some((line) => line.phase === 'process'));
  const steps = lines.flatMap((line) => line.steps);
  const cut = steps.find((row) => row.step === 'holder');
  assert.ok(cut, '断开也落一点');
  assert.equal(cut.ok, false);
  assert.equal(cut.bytes, null, '断开就没有回话字节（不拿请求体冒充）');
  await tickUntil(delivery, () => sent.length === 2);
  assert.deepEqual(sent.map((row) => row.opts.caller), ['side-window', 'group:bridge'],
    'holder 写不上也照常把开场和那句话递进去');
});

test('四十秒超时以后重试：接上首趟的那一趟标 joined', async (t) => {
  // 首趟读分支 1600ms，限时 1200ms（假程序首次起 500ms，不把限时压到一秒以下）：
  // 到点先落一行 timeout，它自己跑完（afterTimeout）再落一行；重试那一趟排在
  // 同工作区的队尾、等它完、拿回那扇已经醒着的窗——点里写明 joined。
  const home = fakeHome({ delays: { branch: 1_600 } });
  const { delivery, lines } = await rig(t, { home, timeoutMs: 1_200 });
  delivery.receive(wakeRecord('side-1', 'fp-join'));
  await tickUntil(delivery,
    () => lines.some((line) => line.attempt === 2 && line.phase === 'process'), '重试那一趟没走到进程起来');
  const routes = lines.filter((line) => line.phase === 'route' && (!line.part || line.part === 1));
  const timedOut = routes.filter((line) => line.result === 'timeout');
  assert.equal(timedOut.length, 1, '超时那一下先落一行');
  assert.equal(timedOut[0].attempt, 1);
  assert.ok(timedOut[0].totalMs >= 1_200, '超时那一行记的是到点那一刻');
  const late = routes.find((line) => line.afterTimeout === true);
  assert.equal(late.attempt, 1, '是同一趟');
  assert.equal(late.result, 'window', '它自己跑完了：那扇窗真醒过来了');
  assert.notEqual(late.joined, true, '跑完的是它自己，不是接上的（joined 只写 true）');
  const second = routes.find((line) => line.attempt === 2);
  assert.equal(second.result, 'window');
  assert.equal(second.joined, true, '重试那一趟接上首趟，点里写明');
  assert.ok(lines.some((line) => line.attempt === 2 && line.phase === 'process'));
});

for (const [label, delays] of [
  ['到点时还没提交（读分支慢）', { branch: 1_600 }],
  ['提交以后写 holder 拖过了线', { holder: 1_600 }],
]) {
  test(`原会话接回 · 家桥递的那句 · ${label}：分窗走开了，开场照样跟那句进同一轮`, async (t) => {
    const home = fakeHome({ delays });
    const side = { ...SIDE, side: { ...SIDE.side, resume: 'session' } };
    const { delivery, lines, sent } = await rig(t, { home, side, timeoutMs: 1_200 });
    delivery.receive(wakeRecord('side-1', 'fp-session'));
    await tickUntil(delivery, () => sent.some((row) => row.message.includes('回来吧')), '叫醒那句哪扇窗都没进');
    const woke = sent.filter((row) => row.message.includes('回来吧'));
    assert.equal(woke[0].id, 'side-1', '进的是被叫回的副窗，没退回主窗');
    assert.ok(woke[0].message.startsWith('你回来了。'), '开场在那句前面、同一轮');
    assert.equal(woke[0].message.split('你回来了。').length, 2, '开场只出现一次');
    assert.ok(woke[0].message.includes('ORD-7'), '开场里列着这条线上的单');
    await tickUntil(delivery, () => lines.some((line) => line.afterTimeout === true)
      && lines.some((line) => line.phase === 'process'), '首趟到点以后没落定，或副窗进程没起来');
    assert.ok(lines.some((line) => line.phase === 'route' && line.result === 'timeout'), '这一趟真到点了');
    assert.equal(sent.filter((row) => row.message.includes('回来吧')).length, 1, '叫醒那句只进一次');
    assert.equal(sent.filter((row) => row.id === 'side-1').length, 1, '原会话接回只起一轮');
  });
}

function parkedWake(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'home-pending.json'), 'utf8')).pending
    .find((row) => row.content === '回来吧' && row.windowId === 'side-1' && !row.diverting);
}

// 改投落了盘、首轮还没开始：待递那行带着开场；直接递，或重开 App 从盘上重读再递，都是开场 + 那句一轮。
// 不重开那一种窗口上的东西还在：开场要是同时留在窗口上，递的时候会再认领一份。
async function deliverParked({ delivery, restart, sent, dir }, { reopen }) {
  assert.equal(sent.length, 0, '首轮还没开始');
  assert.ok(parkedWake(dir).opening?.startsWith('你回来了。'), '落盘的待递那行带着开场');
  const after = reopen ? restart(delivery) : delivery;
  await tickUntil(after, () => sent.length > 0, '那句没递出去');
  assert.equal(sent.length, 1, '原会话接回只起一轮');
  assert.equal(sent[0].id, 'side-1');
  assert.ok(sent[0].message.startsWith('你回来了。'), '开场在那句前面、同一轮');
  assert.equal(sent[0].message.split('你回来了。').length, 2, '开场只出现一次');
  assert.ok(sent[0].message.includes('ORD-7'), '开场里列着这条线上的单');
  assert.ok(sent[0].message.includes('回来吧'));
  await tickUntil(after, () => !parkedWake(dir), '那句起跑以后待递那行没清掉');
}

for (const [label, reopen] of [['直接递', false], ['重开 App 再递', true]]) {
  test(`原会话接回 · 家桥递的那句 · 没到点：开场交回分窗、跟着待递落盘，${label}是开场 + 那句一轮`, async (t) => {
    const side = { ...SIDE, side: { ...SIDE.side, resume: 'session' } };
    const ctx = await rig(t, { side });
    ctx.delivery.receive(wakeRecord('side-1', 'fp-steady'));
    await until(() => ctx.lines.some((line) => line.phase === 'route' && line.result === 'window') && parkedWake(ctx.dir),
      '分窗没落定，或那句没改投到被叫回的副窗');
    assert.ok(!ctx.lines.some((line) => line.phase === 'route' && line.result === 'timeout'), '这一趟没到点');
    await deliverParked(ctx, { reopen });
  });
}

test('原会话接回 · 家桥递的那句 · 副窗满了排队、等到位子放行：开场交回放行那一处、跟着待递落盘，重开 App 再递也是开场 + 那句一轮', async (t) => {
  const side = { ...SIDE, side: { ...SIDE.side, resume: 'session' } };
  const ctx = await rig(t, { side, sideLimit: 0 });
  ctx.delivery.receive(wakeRecord('side-1', 'fp-drain'));
  await until(() => ctx.queue.queued().length === 1, '副窗满了，那句没排进队');
  assert.equal(parkedWake(ctx.dir), undefined, '排着队的时候还没改投');
  ctx.rosterStore.workspaces.find((row) => row.id === 'ws').sideLimit = 3;
  await ctx.queue.drain('ws');
  await until(() => parkedWake(ctx.dir), '放行以后那句没改投到被叫回的副窗');
  await deliverParked(ctx, { reopen: true });
});

test('原会话接回 · 家桥递的那句 · 没到点、还在写 holder 时后到的一句先进了窗口：开场跟先进窗口的那句走、只发一次，前一句原话照常到', async (t) => {
  const home = fakeHome();
  let openHolder;
  let atHolder = false;
  const holderGate = new Promise((resolve) => { openHolder = resolve; });
  const requestData = home.requestData;
  home.requestData = async (...args) => {
    if (args[0] === 'patch') { atHolder = true; await holderGate; }
    return requestData(...args);
  };
  const side = { ...SIDE, side: { ...SIDE.side, resume: 'session' } };
  const { delivery, lines, sent, manager } = await rig(t, { home, side, timeoutMs: 15_000 });
  delivery.receive(wakeRecord('side-1', 'fp-first'));
  try {
    await until(() => atHolder, '前一句的接回没走到写 holder');
    assert.equal(manager.get('side-1').side.collected, false, '名册已经落成醒着');
    const later = wakeRecord('side-1', 'fp-later');
    later.message.content = '后到的那句';
    delivery.receive(later);
    await tickUntil(delivery, () => sent.some((row) => row.message.includes('后到的那句'))
      && !delivery.hasPending('side-1'), '后到的那句没进窗口');
    assert.equal(sent.length, 1, '前一句还在等 holder');
    assert.ok(sent[0].message.startsWith('你回来了。'), '开场跟着先进窗口的那句');
  } finally { openHolder(); }
  await tickUntil(delivery, () => sent.some((row) => row.message.includes('回来吧'))
    && !delivery.hasPending('side-1'), '前一句没递出去');
  assert.ok(!lines.some((line) => line.phase === 'route' && line.result === 'timeout'), '前一句没到点');
  assert.equal(sent.length, 2, '两句各一轮');
  assert.ok(sent.every((row) => row.id === 'side-1'));
  assert.equal(sent.filter((row) => row.message.includes('回来吧')).length, 1, '前一句原话到了、只一次');
  assert.equal(sent.map((row) => row.message).join('\n').split('你回来了。').length, 2, '开场两轮合起来只出现一次');
  assert.ok(!sent[1].message.startsWith('你回来了。'), '前一句不再带开场');
});

test('不走家桥的那条路失败：这一趟的 route 点照样落（不打的只是 process 那行）', async (t) => {
  const home = fakeHome({ failures: { main: '500' } });
  const { dispatch, lines } = await rig(t, { home });
  const result = await dispatch.routeSide('main', 'side-1', () => {});
  assert.equal(result.id, 'main', '失败照老路退回主窗');
  assert.equal(lines.filter((line) => line.phase === 'route').length, 1, '这一趟的 route 点落了');
  const route = lines.find((line) => line.phase === 'route');
  assert.equal(route.result, 'fail');
  assert.equal(route.target, 'side-1');
  const read = route.steps.find((row) => row.step === 'main_thread_read');
  assert.equal(read.ok, false, '读不到那一下也看得见');
  assert.equal(lines.filter((line) => line.phase === 'process').length, 0, '免掉的是 process 那行');
});

test('落盘形状：六样一样不丢，只有 read 能在装不下时剪短', () => {
  const lines = [];
  const timing = createSideTiming({ write: (line) => {
    for (const text of toLogLines(line)) lines.push({ text, line: JSON.parse(text) });
  } });
  // 审查时那条长口子：编码后 412 字，解码后回到正常长度
  const run = timing.run({ target: '4e8f916f-b60a-46fe-a5ba-79db981d862a', fingerprint: 'f'.repeat(64) });
  const attempt = run.at(1);
  const path412 = `/api/threads/${encodeURIComponent(LONG_THREAD)}`;
  assert.equal(path412.length, 412, '和审查时那条一样长');
  attempt.station('branch_read')({ read: path412, bytes: 123, ok: true });
  attempt.settle({ type: 'window' });
  assert.equal(lines.length, 1);
  const one = lines[0].line.steps[0];
  assert.equal(one.step, 'branch_read');
  assert.ok(Number.isFinite(one.atMs) && Number.isFinite(one.ms));
  assert.equal(one.read, `/api/threads/${LONG_THREAD}`, 'read 是解码后的线名');
  assert.equal(one.bytes, 123);
  assert.equal(one.ok, true);
  assert.ok(lines[0].text.length <= 480, `一行装得下 logbook：${lines[0].text.length}`);

  // 30 站的长趟：切成几段，每段 logbook 都装得下，拼回去一站不少
  lines.length = 0;
  const long = timing.run({ target: 'side-2', fingerprint: 'fp-long' });
  const many = long.at(1);
  for (let i = 0; i < 30; i++) many.station(`站${i}`, { read: '/api/threads/x', bytes: 1234, ok: true })();
  many.settle({ type: 'window', id: 'side-2' });
  assert.ok(lines.length > 1, '装不下就切段');
  for (const row of lines) {
    assert.ok(row.text.length <= 480, `每段都不超 500 字：${row.text.length}`);
    assert.equal(row.line.target, 'side-2');
    assert.equal(row.line.fingerprint, 'fp-long');
    assert.equal(row.line.attempt, 1);
    assert.equal(row.line.phase, 'route');
    assert.equal(row.line.result, 'window');
    assert.ok(Number.isFinite(row.line.totalMs));
    assert.equal(typeof row.line.part, 'number', '分段以后每一行都带 part');
  }
  const parts = lines.map((row) => row.line);
  assert.deepEqual(parts.map((part) => part.part), parts.map((_, index) => index + 1));
  assert.equal(new Set(parts.map((part) => part.parts)).size, 1);
  const all = parts.flatMap((part) => part.steps);
  assert.equal(all.length, 30, '一站不丢');
  assert.deepEqual(all.map((row) => row.step), Array.from({ length: 30 }, (_, i) => `站${i}`));
  assert.equal(all[0].bytes, 1234, '读家的明细在');

  // 一站自己就放不下：只剪 read（留开头、末尾「…」、另带 readCut），别的六样一个不丢
  lines.length = 0;
  const huge = timing.run({ target: 'side-3', fingerprint: 'fp-huge' });
  const single = huge.at(1);
  const deepHuge = `/api/threads/${encodeURIComponent('项'.repeat(1_200))}`;
  single.station('branch_read')({ read: deepHuge, bytes: 9_876, ok: false });
  single.settle({ type: 'window', id: 'side-3' });
  assert.equal(lines.length, 1, '一站也切不成两段：就在这一站里剪');
  const trimmed = lines[0].line.steps[0];
  assert.ok(lines[0].text.length <= 480);
  assert.equal(trimmed.step, 'branch_read');
  assert.equal(trimmed.readCut, true, '剪过的写明');
  assert.ok(trimmed.read.endsWith('…'), '留开头、末尾加「…」');
  assert.ok(trimmed.read.startsWith('/api/threads/'));
  assert.equal(trimmed.bytes, 9_876, 'bytes 不剪');
  assert.equal(trimmed.ok, false, 'ok 不剪');
});