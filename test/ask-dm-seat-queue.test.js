// 收着的副窗排进「等座位」的队时，这条接口当场回、算递出去；
// 排队那条后来开出窗、真进了队，那一轮再出错就记一行 server-log
//（哪件待拍板、哪扇窗、什么原因），⛔ 留一个没人接的 rejection。
const { test } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');

const { createDispatcher } = require('../src/lib/dispatch');
const { createSideQueue } = require('../src/lib/side-queue');
const { deliverAskDm } = require('../src/lib/ask-dm');
const { buildIdentity } = require('../src/lib/identity');

const tick = () => new Promise((resolve) => setImmediate(resolve));

// 真的 dispatcher + 真的叫回队列，只把开窗、脑子、失败出口换成能控的假货。
function makeRig({ failMessage = () => ({ id: null }) } = {}) {
  const rows = [{ id: 'side', workspace: 'worker', transport: 'local',
    side: { collected: true, parent: 'main', branch: 'branch', parentThread: 'topic' } }];
  const manager = new EventEmitter();
  const runtimes = new Map(rows.map((row) => [row.id, { queue: [], currentJob: null }]));
  manager.registry = new Map(rows.map((row) => [row.id, row]));
  manager.get = (id) => manager.registry.get(id);
  manager.runtime = (id) => runtimes.get(id);
  const turns = [];
  manager.sendBackgroundMessage = (id, message) => {
    manager.runtime(id).queue.push({ message });
    return new Promise((resolve, reject) => { turns.push({ id, resolve, reject }); });
  };
  const dispatcher = createDispatcher({ manager, identity: buildIdentity(rows, []),
    hub: { post() {}, broadcast() {} }, config: {} });
  let openSide = async () => ({ ok: false, code: 'side_limit' });
  const queue = createSideQueue({ sides: {}, rosterStore: { roster: rows }, failMessage,
    openings: { openSide: (...args) => openSide(...args) } });
  dispatcher.setSideRouter({ routeSide: async (_parent, id, enqueue) => {
    const result = await queue.place({ workspace: 'worker', thread: 'topic', sideId: id },
      { message: { record: { message: { content: 'answer' } }, enqueue } });
    return result.queued ? { queued: true } : { id: result.id };
  } });
  return { manager, dispatcher, queue, runtimes, turns,
    release: () => { openSide = async () => ({ ok: true, id: 'side' }); },
    breakOpen: () => { openSide = async () => ({ ok: false, status: 500, error: 'boom' }); } };
}

test('waiting for a seat answers at once (C-001 ②), and the turn it later runs is still watched',
  async () => {
    const rig = makeRig();
    const logs = [];
    const unhandled = [];
    const onUnhandled = (error) => unhandled.push(error);
    process.on('unhandledRejection', onUnhandled);
    try {
      let settled = null;
      const delivery = deliverAskDm({ dispatcher: rig.dispatcher, manager: rig.manager,
        say: (line) => logs.push(line) }, 'side', 'answer', { ask: 7, thread: 'topic' });
      void delivery.then(() => { settled = 'ok'; }, () => { settled = 'fail'; });
      await tick(); await tick();
      assert.equal(settled, 'ok', '排进等座位的队就算递出去');
      assert.equal(rig.runtimes.get('side').queue.length, 0, '这时目标窗口的队还是空的');
      assert.deepEqual(logs, [], '等座位本身不记日志');

      // 座位放开：叫回开出窗，话真进了那扇窗的队
      rig.release();
      await rig.queue.drain('worker');
      await tick(); await tick();
      assert.equal(rig.turns.length, 1, '话进了那扇窗的队');

      // 那一轮失败：一行日志（哪件待拍板、哪扇窗、什么原因），没人接的 rejection 一个不留
      rig.turns[0].reject(new Error('turn failed after capacity wait'));
      await tick(); await tick();
      assert.equal(logs.length, 1, '那一轮失败只记一行');
      assert.match(logs[0], /待拍板 #7/);
      assert.match(logs[0], /side/);
      assert.match(logs[0], /turn failed after capacity wait/);
      assert.deepEqual(unhandled.map(String), []);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
  });

test('a queued entry that finally lands nowhere keeps the existing failure exit, adds no line of its own',
  async () => {
    const failures = [];
    const rig = makeRig({ failMessage: (message, failure) => {
      failures.push(failure);
      return { id: null };
    } });
    const logs = [];
    let settled = null;
    const delivery = deliverAskDm({ dispatcher: rig.dispatcher, manager: rig.manager,
      say: (line) => logs.push(line) }, 'side', 'answer', { ask: 8, thread: 'topic' });
    void delivery.then(() => { settled = 'ok'; }, () => { settled = 'fail'; });
    await tick(); await tick();
    assert.equal(settled, 'ok');

    rig.breakOpen();
    await rig.queue.drain('worker');
    await tick(); await tick();
    assert.equal(failures.length, 1, '叫回开不出窗，走现有失败出口');
    assert.equal(settled, 'ok', '已经回过的话不因为后来叫回失败再翻一次');
    assert.deepEqual(logs, [], '那份失败报告归现有出口，ask-dm 不另记一份');
  });
test('a turn that is stopped or skipped after it went in still leaves exactly one line (B3)', async () => {
  const cases = [
    [{ interrupted: true }, /那一轮被停了/],
    [{ skipped: 'stale', reason: '过点了' }, /没接：过点了/],
  ];
  for (const [result, expected] of cases) {
    const rig = makeRig();
    rig.release();                     // 有座位：马上叫回、进队
    const logs = [];
    let settled = null;
    const delivery = deliverAskDm({ dispatcher: rig.dispatcher, manager: rig.manager,
      say: (line) => logs.push(line) }, 'side', 'answer', { ask: 9, thread: 'topic' });
    void delivery.then(() => { settled = 'ok'; }, () => { settled = 'fail'; });
    await tick(); await tick();
    assert.equal(settled, 'ok');
    assert.equal(rig.turns.length, 1, '那一轮进了队');
    rig.turns[0].resolve(result);
    await tick(); await tick();
    assert.equal(logs.length, 1, `${JSON.stringify(result)} 只记一行`);
    assert.match(logs[0], /待拍板 #9/);
    assert.match(logs[0], expected);
  }
});
