// 待拍板回复（带 ask 的那条私聊）挑哪扇窗：这条线在这只鼠手上的副窗 → 收着的叫回 →
// 没有就进主窗；她平常的私聊照旧看最后发信那扇窗。走生产装配：真 HomeInbox → 真
// HomeDelivery → 真 createSideDispatch。假的只有模型/网络（get/post/download）、
// 叫回开窗那一下（openings.open）和窗口收话那一下（manager.sendBackgroundMessage）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const HomeInbox = require('../src/lib/HomeInbox');
const HomeDelivery = require('../src/lib/HomeDelivery');
const HomeDmSent = require('../src/lib/HomeDmSent');
const { createSideDispatch } = require('../src/lib/side-dispatch');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 1000; i++) { if (check()) return; await sleep(10); }
  assert.fail('home delivery did not settle');
}
function homeWindow(id, address, mouse, extra = {}) {
  return { id, workspace: 'seat', transport: 'local', homeIdentity: { id: address, aliases: [] },
    workspaceIdentity: { id: mouse, aliases: [] }, ...extra };
}

function rig(windows, { lastDm = {}, onOpen = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-dm-ask-'));
  const sends = [], posts = [], opens = [], resumes = [];
  const manager = {
    list: () => windows,
    get: id => windows.find(row => row.id === id) || null,
    runtime: () => null,
    status: () => Object.fromEntries(windows.map(row => [row.id, { state: 'idle', queueLength: 0 }])),
    sendBackgroundMessage(id, _message, options) {
      sends.push(id);
      options.onStart();
      return Promise.resolve({});
    },
  };
  const dmSent = new HomeDmSent(dir, () => {});
  for (const [mouse, windowId] of Object.entries(lastDm)) dmSent.record(mouse, windowId);
  const router = createSideDispatch({
    openings: { fallbackWindow: workspaceId => windows.find(row => row.workspace === workspaceId && !row.side)?.id || null,
      async open(request) {
      opens.push(request.workspaceId);
      const side = windows.find(row => row.id === onOpen?.(request));
      if (!side) return { ok: false, status: 500, error: 'no such side' };
      resumes.push(side.id);
      side.side.collected = false;
      return { ok: true, id: side.id };
    } },
    rosterStore: { roster: windows, workspaces: [{ id: 'seat', homeIdentity: { id: 'mouse-a' } }] },
    homeBridge: {}, threads: {}, queue: { onCollected() {}, queued: () => [] }, say: () => {},
  });
  const delivery = new HomeDelivery({ manager, directory: dir, dmSent,
    connected: () => true, get: async () => ({}), post: async route => { posts.push(route); },
    download: async () => Buffer.from(''), say: () => {} });
  delivery.sideRouter = router;
  delivery.start();
  const inbox = new HomeInbox({ getWindows: manager.list,
    observe: record => delivery.receive(record), baselineMessage: () => {} });
  return { dir, delivery, inbox, sends, posts, opens, resumes,
    cleanup: () => { delivery.destroy(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

function dm(mouse, content, extra = {}) {
  return { type: 'dm', sender: 'human', target: mouse, dmId: `dm-${Math.random()}`, content, ...extra };
}

test('待拍板回复进拿着这条线的那扇副窗，不进最后私聊那扇', async t => {
  const windows = [
    homeWindow('main-a', 'mouse-a', 'mouse-a'),
    homeWindow('side-w9', 'mouse-a-s11111111', 'mouse-a', {
      side: { parent: 'main-a', branch: '鼠鼠 · W9 · 线', parentThread: '壳子 · 线', collected: false } }),
    homeWindow('side-other', 'mouse-a-s22222222', 'mouse-a', {
      side: { parent: 'main-a', branch: '鼠鼠 · 别的', parentThread: '别的线', collected: false } }),
  ];
  const h = rig(windows, { lastDm: { 'mouse-a': 'side-other' } });
  t.after(h.cleanup);

  h.inbox.dm(dm('mouse-a', '【回复了待拍板 #72】…',
    { ask: { id: 72, thread: '鼠鼠 · W9 · 线' } }));
  await until(() => h.delivery.queue.pending('side-w9').length === 1);
  assert.deepEqual(h.delivery.queue.pending('side-other'), []);
  assert.deepEqual(h.delivery.queue.pending('main-a'), []);

  h.delivery.tick();
  await until(() => h.sends.length === 1);
  assert.deepEqual(h.sends, ['side-w9']);
  assert.deepEqual(h.opens, [], '醒着的副窗不用叫回');
});

test('拿着这条线的副窗收着：叫回再进，不进主窗也不进最后私聊那扇', async t => {
  const windows = [
    homeWindow('main-a', 'mouse-a', 'mouse-a'),
    homeWindow('side-w9', 'mouse-a-s11111111', 'mouse-a', {
      side: { parent: 'main-a', branch: '鼠鼠 · W9 · 线', parentThread: '壳子 · 线', collected: true } }),
    homeWindow('side-other', 'mouse-a-s22222222', 'mouse-a', {
      side: { parent: 'main-a', branch: '鼠鼠 · 别的', parentThread: '别的线', collected: false } }),
  ];
  const h = rig(windows, { lastDm: { 'mouse-a': 'side-other' }, onOpen: () => 'side-w9' });
  t.after(h.cleanup);

  h.inbox.dm(dm('mouse-a', '【回复了待拍板 #72】…',
    { ask: { id: 72, thread: '壳子 · 线' } }));
  await until(() => h.resumes.length === 1 && h.delivery.queue.pending('side-w9').length === 1);
  assert.deepEqual(h.opens, ['seat'], '叫回走的是叫回开窗那条路');
  assert.deepEqual(h.delivery.queue.pending('main-a'), []);
  assert.deepEqual(h.delivery.queue.pending('side-other'), []);
  h.delivery.tick();
  await until(() => h.sends.length === 1);
  assert.deepEqual(h.sends, ['side-w9'], '叫回以后进的是它，不是主窗也不是最后私聊那扇');
  assert.equal(h.resumes.length, 1, '收着的副窗被叫回一次');
});

test('这只鼠没有窗口拿着这条线：进主窗，也不新开副窗', async t => {
  const windows = [
    homeWindow('main-a', 'mouse-a', 'mouse-a'),
    homeWindow('side-other', 'mouse-a-s22222222', 'mouse-a', {
      side: { parent: 'main-a', branch: '鼠鼠 · 别的', parentThread: '别的线', collected: false } }),
  ];
  const h = rig(windows, { lastDm: { 'mouse-a': 'side-other' } });
  t.after(h.cleanup);

  h.inbox.dm(dm('mouse-a', '【回复了待拍板 #76】…',
    { ask: { id: 76, thread: '谁都没拿着的线' } }));
  await until(() => h.delivery.queue.pending('main-a').length === 1);
  assert.deepEqual(h.delivery.queue.pending('side-other'), []);

  h.delivery.tick();
  await until(() => h.sends.length === 1);
  assert.deepEqual(h.sends, ['main-a']);
  assert.deepEqual(h.opens, [], '没有为它新开副窗');
});

test('同一件的回复和抄送各进各的：一只有那条线上的副窗、一只没有', async t => {
  const windows = [
    homeWindow('main-a', 'mouse-a', 'mouse-a'),
    homeWindow('side-a', 'mouse-a-s11111111', 'mouse-a', {
      side: { parent: 'main-a', branch: '鼠鼠 · W9 · 线', parentThread: '壳子 · 线', collected: false } }),
    homeWindow('main-b', 'mouse-b', 'mouse-b'),
    homeWindow('side-b', 'mouse-b-s33333333', 'mouse-b', {
      side: { parent: 'main-b', branch: '鼠鼠 · 别的', parentThread: '别的线', collected: false } }),
  ];
  const h = rig(windows, { lastDm: { 'mouse-a': 'side-a', 'mouse-b': 'side-b' } });
  t.after(h.cleanup);

  h.inbox.dm(dm('mouse-a', '【回复了待拍板 #72】…', { ask: { id: 72, thread: '壳子 · 线' } }));
  h.inbox.dm(dm('mouse-b', '【抄送】回复了待拍板 #72…', { ask: { id: 72, thread: '壳子 · 线' } }));
  await until(() => h.delivery.queue.pending('side-a').length === 1
    && h.delivery.queue.pending('main-b').length === 1);

  h.delivery.tick();
  await until(() => h.sends.length === 2);
  assert.deepEqual(h.sends.sort(), ['main-b', 'side-a']);
  assert.deepEqual(h.delivery.queue.pending('side-b'), [], '抄送那只不进它最后私聊的那扇');
});

test('不带 ask 的平常私聊照旧进最后发信那扇；ask 形状不对的也照旧', async t => {
  const windows = [
    homeWindow('main-a', 'mouse-a', 'mouse-a'),
    homeWindow('side-w9', 'mouse-a-s11111111', 'mouse-a', {
      side: { parent: 'main-a', branch: '鼠鼠 · W9 · 线', parentThread: '壳子 · 线', collected: false } }),
    homeWindow('side-other', 'mouse-a-s22222222', 'mouse-a', {
      side: { parent: 'main-a', branch: '鼠鼠 · 别的', parentThread: '别的线', collected: false } }),
  ];
  const h = rig(windows, { lastDm: { 'mouse-a': 'side-other' } });
  t.after(h.cleanup);

  h.inbox.dm(dm('mouse-a', '平常一句'));
  h.inbox.dm(dm('mouse-a', '带的是坏 ask：id 不是整数', { ask: { id: '72', thread: '鼠鼠 · W9 · 线' } }));
  h.inbox.dm(dm('mouse-a', '带的是坏 ask：线名空着', { ask: { id: 72, thread: '  ' } }));
  h.inbox.dm(dm('mouse-a', '带的是坏 ask：不是对象', { ask: '72' }));
  await until(() => h.delivery.queue.pending('side-other').length === 4);
  assert.deepEqual(h.delivery.queue.pending('side-w9'), []);
  assert.deepEqual(h.delivery.queue.pending('main-a'), []);
});