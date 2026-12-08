'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const HomeDelivery = require('../src/lib/HomeDelivery');
const HomeInbox = require('../src/lib/HomeInbox');
const HomeQueue = require('../src/lib/HomeQueue');
const { createSideDispatch } = require('../src/lib/side-dispatch');
const { createSideWindows } = require('../src/lib/side-window');
const { createSideQueue } = require('../src/lib/side-queue');
const { createWindowOpening } = require('../src/lib/window-opening');
const { createRosterStore } = require('../src/lib/roster-store');
const { normalizeAgent } = require('../src/config');
const { freshTurnNote } = require('../src/lib/side-briefing');
const { homeThreadName } = require('./home-thread-url.cjs');

async function until(check) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('collected-side delivery did not settle');
}

function collectedSideDelivery(t, collision, resume = 'session') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-resume-delivery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logs = [], sent = [], resumeCalls = [], reading = new Set();
  const workspaces = [{ id: 'architect', displayName: '前台', workDir: dir,
    homeIdentity: { id: 'architect', aliases: ['前台'] } }];
  const raw = [
    { id: 'main', displayName: '前台' },
    ...['A', 'B'].map(key => ({ id: `side${key}`, displayName: `前台 · 线${key}`,
      homeIdentity: { id: `architect-s${key.toLowerCase()}`, aliases: [] },
      side: { parent: 'main', parentThread: `线${key}`, branch: `前台 · 线${key}`,
        collected: true, resume } })),
  ].map(row => ({ transport: 'local', runner: 'exec', exec: { command: '/bin/true' },
    workspace: 'architect', workDir: dir, ...row }));
  const windows = new Map(raw.map(row => [row.id, normalizeAgent(row, workspaces)]));
  const manager = {
    get: id => windows.get(id) || null,
    list: () => [...windows.values()],
    runtime: () => null,
    status: () => Object.fromEntries([...windows.keys()].map(id => [id, { state: 'idle', queueLength: 0 }])),
    rename(id, cfg) { windows.set(id, cfg); return true; },
    add() { throw new Error('no new side expected'); },
    async sendBackgroundMessage(id, text, opts) { sent.push({ id, text, opts }); opts.onStart?.(); return {}; },
  };
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: raw }));
  const rosterStore = createRosterStore({ manager, identity: { replace() {} }, workspace: { refresh() {} },
    config: { workspaces }, roster: raw, agentsFile });
  const gates = new Map(), releases = new Map();
  for (const key of ['A', 'B']) {
    gates.set(key, new Promise(resolve => releases.set(key, resolve)));
    if (!collision) releases.get(key)();
  }
  const rows = ['A', 'B'].flatMap(key => [
    { thread: `线${key}`, name: `线${key}`, kind: '主线', status: 'building', project: 'p' },
    { thread: `前台 · 线${key}`, name: `前台 · 线${key}`, kind: '分支', status: 'building',
      parent: `线${key}`, owner: 'architect', project: 'p' },
  ]);
  const homeBridge = {
    threadProtocol: new (require('../src/lib/HomeThreadProtocol'))('external'),
    async requestData(method, endpoint, body) {
      if (endpoint.startsWith('/api/threads?')) {
        const query = new URL(endpoint, 'http://fixture').searchParams;
        return rows.filter(row => (!query.get('parent') || row.parent === query.get('parent'))
          && (!query.get('kind') || row.kind === query.get('kind')));
      }
      if (endpoint.startsWith('/api/threads/')) {
        const name = homeThreadName(endpoint);
        const row = rows.find(item => item.name === name);
        if (method === 'patch') { Object.assign(row, body); return { ok: true }; }
        if (name.startsWith('前台 · ')) {
          const key = name.at(-1);
          reading.add(key);
          await gates.get(key);
        }
        return row;
      }
      if (endpoint === '/api/orders?brief=1&thread=%E7%BA%BF') return { orders: [] };
      return {};
    },
  };
  const sides = createSideWindows({ manager, rosterStore, homeBridge,
    logbook: { append: row => logs.push(row.text) } });
  const prepare = sides.prepare;
  t.mock.method(sides, 'prepare', args => { resumeCalls.push(args.id); return prepare(args); });
  const openings = createWindowOpening({ manager, rosterStore, sides, homeBridge, validateConfig: () => null });
  let dispatch;
  const queue = createSideQueue({ sides, openings, threads: sides.threads, rosterStore,
    say: text => logs.push(text), failMessage: (...args) => dispatch.failMessage(...args) });
  openings.setQueue(queue);
  dispatch = createSideDispatch({ openings, rosterStore, homeBridge, threads: sides.threads, queue,
    say: text => logs.push(text), reportGroup: async text => logs.push(text), timeoutMs: 2000 });
  const delivery = new HomeDelivery({ manager, directory: dir, connected: () => true,
    get: async () => ({}), post: async () => ({}), download: async () => Buffer.from(''),
    say: (level, text) => logs.push(`${level} ${text}`) });
  delivery.sideRouter = dispatch;
  delivery.start();
  t.after(() => { delivery.destroy(); for (const release of releases.values()) release(); });
  const inbox = new HomeInbox({ getWindows: manager.list, observe: record => delivery.receive(record),
    baselineMessage: () => {} });
  inbox.group({ type: 'message', sender: 'architect', room: 'group-dev',
    content: '两只副窗都接这句话', to: ['architect-sa', 'architect-sb'] });
  return { dir, sides, reading, releases, resumeCalls, sent, delivery, logs, agentsFile, queue };
}

for (const collision of [false, true]) for (const resume of ['session', 'fresh']) {
  test(`real collected-side delivery chain: ${collision ? '21:11 concurrent A then B resumes' : 'no concurrent resume'} (${resume})`, async t => {
    const rig = collectedSideDelivery(t, collision, resume);
    if (collision) {
      await until(() => rig.reading.has('A'));
      let manualDone = false;
      const manual = (async () => {
        const a = await rig.sides.prepare({ id: 'sideA' });
        const b = await rig.sides.prepare({ id: 'sideB' });
        manualDone = true;
        return { a, b };
      })();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(manualDone, false);
      rig.releases.get('A')();
      await until(() => rig.resumeCalls.filter(id => id === 'sideB').length === 2);
      assert.equal(manualDone, false);
      rig.releases.get('B')();
      const result = await manual;
      assert.equal(result.a.resuming, true);
      assert.equal(result.b.ok, true);
    }
    await until(() => new HomeQueue(rig.dir).diverting().length === 0);
    const pending = JSON.parse(fs.readFileSync(path.join(rig.dir, 'home-pending.json'), 'utf8')).pending;
    assert.deepEqual(pending.map(row => row.windowId).sort(), ['sideA', 'sideB']);
    assert.ok(pending.every(row => !row.diverting && row.content === '两只副窗都接这句话'));
    const roster = JSON.parse(fs.readFileSync(rig.agentsFile, 'utf8')).agents;
    assert.ok(roster.filter(row => row.side).every(row => row.side.collected === false));
    assert.deepEqual(rig.queue.queued(), []);
    assert.ok(!rig.logs.some(line => String(line).includes('分窗失败')));
    rig.delivery.tick();
    await until(() => new HomeQueue(rig.dir).state.pending.length === 0);
    const groups = rig.sent.filter(row => row.opts.caller === 'group:bridge');
    assert.deepEqual(groups.map(row => row.id).sort(), ['sideA', 'sideB']);
    assert.ok(groups.every(row => row.text.includes('两只副窗都接这句话')));
    if (resume === 'session') {
      assert.deepEqual(rig.sent.map(row => [row.id, row.opts.caller]).sort(),
        [['sideA', 'group:bridge'], ['sideB', 'group:bridge']],
        '接到一句话的副窗只起一轮：接回开场和那条消息是同一条输入');
      return;
    }
    // 新会话接回：一起等同一次接回的那一跳（collision 时手动那两次 prepare）不再发开场。
    for (const id of ['sideA', 'sideB']) {
      const mine = rig.sent.filter(row => row.id === id);
      assert.deepEqual(mine.map(row => row.opts.caller), ['side-window', 'group:bridge'],
        `${id}：开场一轮在前、只一次，那句话一轮在后`);
      assert.equal(mine[0].opts.resumeTrigger, true);
      assert.ok(!mine[0].text.includes('两只副窗都接这句话'), `${id}：那句话不拼进开场`);
    }
  });
}

test('a message that joins an in-flight resume does not take the opening a second time (C-001、R2-5)', async () => {
  const { createSideResume } = require('../src/lib/side-resume');
  const cfg = { id: 'side-1', displayName: '前台 · 线', workspace: 'ws', workDir: '/tmp',
    side: { parent: 'main', parentThread: '线', branch: '前台 · 线', collected: true, resume: 'session' } };
  const rosterStore = { roster: [cfg], workspaces: [{ id: 'ws', displayName: '前台', workDir: '/tmp' }] };
  let openGate;
  const gate = new Promise(resolve => { openGate = resolve; });
  let writes = 0;
  const sides = createSideResume({
    manager: { get: () => ({ id: 'main' }) },
    rosterStore,
    threads: {
      getThread: async () => null,
      writeHolder: async () => { writes += 1; if (writes === 1) await gate; },
    },
    homeBridge: null,
    sideCfgOf: id => (id === 'side-1' ? cfg : null),
    collecting: new Set(),
    commitSide: () => {},
    briefingContext: async () => ({ orders: [] }),
    sendFirst: () => {},
    isIdleNow: () => false,
    armIdle: () => {},
    say: () => {},
  });
  const first = sides.prepare({ id: 'side-1' });
  await new Promise(resolve => setTimeout(resolve, 5));
  const joinedOne = sides.prepare({ id: 'side-1' });
  await new Promise(resolve => setTimeout(resolve, 5));
  openGate();
  const [a, b] = await Promise.all([first, joinedOne]);
  assert.equal(a.ok, true);
  assert.ok(a.opening, '真跑接回的那次拿到开场');
  assert.equal(b.existing, true);
  assert.equal(b.resuming, true, '这次接回还在途，它搭上了');
  assert.equal(b.opening, undefined, '搭上的那一跳不再拿开场（开场只发一遍）');
});

// 一起等同一次接回的那一条，算不算「这扇窗在用」只看窗口收没收下它的话。
async function joinedResume() {
  const { createSideResume } = require('../src/lib/side-resume');
  let cfg = { id: 'side-1', displayName: '前台 · 线', workspace: 'ws', workDir: '/tmp',
    side: { parent: 'main', parentThread: '线', branch: '前台 · 线', collected: true, resume: 'session' } };
  const rosterStore = { roster: [cfg], workspaces: [{ id: 'ws', displayName: '前台', workDir: '/tmp' }] };
  let openGate;
  const gate = new Promise(resolve => { openGate = resolve; });
  const holders = [];
  const sides = createSideResume({
    manager: { get: () => ({ id: 'main' }) },
    rosterStore,
    threads: {
      getThread: async () => null,
      writeHolder: async (_branch, holder) => { holders.push(holder); if (holders.length === 1) await gate; },
    },
    homeBridge: null,
    sideCfgOf: id => (id === 'side-1' ? cfg : null),
    collecting: new Set(),
    commitSide: (_id, mutate) => { cfg = mutate({ ...cfg }); },
    briefingContext: async () => ({ orders: [] }),
    sendFirst: () => {},
    isIdleNow: () => false,
    armIdle: () => {},
    say: () => {},
  });
  const first = sides.prepare({ id: 'side-1' });
  await new Promise(resolve => setTimeout(resolve, 5));
  const second = sides.prepare({ id: 'side-1' });
  await new Promise(resolve => setTimeout(resolve, 5));
  openGate();
  const [trigger, waiter] = await Promise.all([first, second]);
  assert.equal(trigger.ranResume, true);
  assert.equal(waiter.resuming, true, '第二条是在接回还在途时搭上的');
  // 叫回它的那一条进了窗口：它自己带着 resumeTrigger，不算别人。
  sides.noteDelivery('side-1', { resumeTrigger: true });
  return { sides, holders, collected: () => cfg.side.collected === true };
}

test('a message that joined the in-flight resume but was never taken in lets the failed resume collect the side', async () => {
  const { sides, holders, collected } = await joinedResume();
  assert.equal(sides.undo('side-1'), true, '一起等的那条没进窗口：这扇窗没人在用，收回');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(collected(), true);
  assert.equal(holders.at(-1), '', 'holder 清空');
});

test('a message that joined the in-flight resume and was taken in keeps the side awake when the resume fails', async () => {
  const { sides, holders, collected } = await joinedResume();
  sides.noteDelivery('side-1', {});
  assert.equal(sides.undo('side-1'), false, '一起等的那条进了窗口：这扇窗在用，不收回');
  assert.equal(collected(), false);
  assert.equal(holders.at(-1), '前台 · 线', 'holder 还是这扇窗');
});

// 新会话接回的开场自己进窗口的队；原会话接回照旧把开场交给发话那一处。
function resumeRig({ resume, collecting = new Set(), throwOnSend = false }) {
  const { createSideResume } = require('../src/lib/side-resume');
  let cfg = { id: 'side-1', displayName: '前台 · 线', workspace: 'ws', workDir: '/tmp', transport: 'local',
    side: { parent: 'main', parentThread: '线', branch: '前台 · 线', collected: true, resume } };
  const sends = [], firsts = [];
  const sides = createSideResume({
    manager: { get: () => ({ id: 'main' }), runtime: () => null, prepareOrderResume() {}, recordOrder() {},
      sendBackgroundMessage: (id, message, options) => {
        if (throwOnSend) throw new Error('fixture: queue refused');
        sends.push({ id, message, options });
        return Promise.resolve({ text: '' });
      } },
    rosterStore: { roster: [cfg], workspaces: [{ id: 'ws', displayName: '前台', workDir: '/tmp' }] },
    threads: { getThread: async () => null, writeHolder: async () => {} },
    homeBridge: null,
    sideCfgOf: id => (id === 'side-1' ? cfg : null),
    collecting,
    commitSide: (_id, mutate) => { cfg = mutate({ ...cfg }); },
    briefingContext: async () => ({ orders: [] }),
    sendFirst: (...args) => firsts.push(args),
    isIdleNow: () => false,
    armIdle: () => {},
    say: () => {},
  });
  return { sides, sends, firsts, collected: () => cfg.side.collected === true };
}

for (const resume of ['session', 'fresh']) {
  test(`a resume that carries no message sends its opening once (${resume})`, async () => {
    const rig = resumeRig({ resume });
    const result = await rig.sides.resume({ id: 'side-1' });
    assert.equal(result.ok, true);
    assert.equal(rig.sends.length + rig.firsts.length, 1, '开场只发一次');
    if (resume === 'fresh') {
      assert.equal(rig.sends[0].options.caller, 'side-window', '新会话接回：开场自己进队');
      assert.equal(rig.sends[0].options.resumeTrigger, true);
      assert.ok(rig.sends[0].message.endsWith(`\n${freshTurnNote(false)}`), '没带话的接回：开场以「没有谁在等你回」那行收尾');
      assert.match(freshTurnNote(false), /没有别人发来的话，也没有谁在等你回/);
    } else {
      assert.equal(rig.firsts.length, 1, '原会话接回：照旧由开窗那一处发');
      assert.ok(!rig.firsts[0][1].includes('没有别人发来的话'), '原会话接回的开场不带这行');
    }
  });
}

test('a fresh resume woken by a message ends its own opening turn with the next-turn note', async () => {
  const rig = resumeRig({ resume: 'fresh' });
  const prepared = await rig.sides.prepare({ id: 'side-1' });
  assert.equal(prepared.opening, null, '开场自己一轮，不交给叫醒那条');
  assert.equal(rig.sends.length, 1);
  assert.ok(rig.sends[0].message.endsWith(`\n${freshTurnNote(true)}`), '开场以「下一轮才进来」那行收尾');
  assert.match(freshTurnNote(true), /没有别人发来的话，叫醒你的那条下一轮才进来/);
  assert.match(freshTurnNote(true), /回复里出现的都是你自己写的话/);
});

test('a fresh opening that cannot be queued goes back to the waking message without the note', async () => {
  const rig = resumeRig({ resume: 'fresh', throwOnSend: true });
  const prepared = await rig.sides.prepare({ id: 'side-1' });
  assert.equal(typeof prepared.opening, 'string', '进不了队：开场交回去和叫醒那条拼一轮');
  assert.ok(prepared.opening.includes('你是「'), '交回去的是开场本身');
  assert.ok(!prepared.opening.includes('没有别人发来的话'), '同一轮就有那条：不写「下一轮才进来」');
});

test('a session resume hands back an opening without the note', async () => {
  const rig = resumeRig({ resume: 'session' });
  const prepared = await rig.sides.prepare({ id: 'side-1' });
  assert.equal(typeof prepared.opening, 'string');
  assert.ok(!prepared.opening.includes('没有别人发来的话'), '原会话接回一字不变');
});

test('a fresh resume refused while the side is being collected sends no opening', async () => {
  const rig = resumeRig({ resume: 'fresh', collecting: new Set(['side-1']) });
  const refused = await rig.sides.prepare({ id: 'side-1' });
  assert.equal(refused.code, 'collect_in_flight');
  assert.deepEqual(rig.sends, [], '一次接回都没跑，开场一次不发');
  assert.equal(rig.collected(), true);
});

// 真窗口（进程是假的）：开场那一轮出了事，叫醒它的那句照窗口队里现有的规矩走。
async function freshOnRuntime(t) {
  const { EventEmitter } = require('node:events');
  const { createSideResume } = require('../src/lib/side-resume');
  const { withOpening } = require('../src/lib/resume-round');
  const sendBackgroundMessage = require('../src/lib/background-message');
  const { makeRuntime, cleanup, prompts } = require('./fixtures/runtime-contract-harness');
  const made = makeRuntime({ runner: 'claude', config: { id: 'side-1' } });
  t.after(() => cleanup(made));
  let cfg = { ...made.cfg, displayName: '前台 · 线', workspace: 'ws',
    side: { parent: 'main', parentThread: '线', branch: '前台 · 线', collected: true, resume: 'fresh' } };
  const manager = Object.assign(new EventEmitter(), {
    get: id => (id === 'side-1' ? cfg : { id: 'main' }), runtime: () => made.rt,
    prepareOrderResume() {}, recordOrder() {}, nameThread() {},
  });
  manager.sendBackgroundMessage = (id, message, options) => sendBackgroundMessage(manager, id, message, options);
  const said = [];
  const sides = createSideResume({ manager,
    rosterStore: { roster: [cfg], workspaces: [{ id: 'ws', displayName: '前台', workDir: made.dir }] },
    threads: { getThread: async () => null, writeHolder: async () => {} }, homeBridge: null,
    sideCfgOf: id => (id === 'side-1' ? cfg : null), collecting: new Set(),
    commitSide: (_id, mutate) => { cfg = mutate({ ...cfg }); },
    briefingContext: async () => ({ orders: [] }), sendFirst: () => assert.fail('no standalone opening'),
    isIdleNow: () => false, armIdle: () => {}, say: text => said.push(text) });
  const prepared = await sides.prepare({ id: 'side-1' });
  assert.equal(prepared.opening, null, '新会话接回不把开场交出去');
  const sentence = made.rt.send(withOpening(prepared.opening, 'HER_SENTENCE'), { source: 'dm', caller: 'dm', resumeTrigger: true });
  const proc = await until(() => made.procs[0]);
  proc.say({ type: 'system', subtype: 'init', session_id: 'fresh-session' });
  await until(() => prompts(proc).length === 1);
  assert.ok(prompts(proc)[0].includes('你是「'), '先写进去的是开场');
  assert.ok(prompts(proc)[0].trimEnd().endsWith(freshTurnNote(true)), '开场那轮以「下一轮才进来」那行收尾');
  assert.ok(!prompts(proc)[0].includes('HER_SENTENCE'), '叫醒那句不在开场那轮里');
  return { ...made, proc, sentence, prompts, said };
}

async function until(check) {
  for (let i = 0; i < 400; i++) {
    const value = check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('the window did not get there');
}

test('a fresh opening turn that is held for review keeps her sentence waiting in the window', async t => {
  const made = await freshOnRuntime(t);
  made.sentence.catch(() => {});
  assert.equal(made.rt.holdForHumanReview(), true);
  await until(() => made.rt.state === 'stopped');
  assert.deepEqual(made.prompts(made.proc).filter(text => text.includes('HER_SENTENCE')), [], '那句没进模型');
  assert.ok(made.rt.queue.some(job => job.message === 'HER_SENTENCE'), '那句还在窗口的队里，没丢');
});

test('a fresh opening turn that fails without a hold lets her sentence run as the next turn', async t => {
  const made = await freshOnRuntime(t);
  made.proc.say({ type: 'result', is_error: true, result: 'fixture: the opening turn failed', session_id: 'fresh-session' });
  await until(() => made.prompts(made.proc).length === 2);
  assert.ok(made.said.some(text => text.includes('接回开场没送到')), '开场那一轮是出错收场的');
  assert.equal(made.prompts(made.proc)[1], 'HER_SENTENCE', '那句原样作为下一轮进去');
  made.proc.say({ type: 'result', result: 'done', session_id: 'fresh-session' });
  assert.equal((await made.sentence).text, 'done');
});

// 原会话接回把开场先挂在窗口上：叫它的那一处还在等就收回交给它，走开了就留着等下一句认领。
function heldRig() {
  const { createSideResume, claimResumeOpening } = require('../src/lib/side-resume');
  let cfg = { id: 'side-1', displayName: '前台 · 线', workspace: 'ws', workDir: '/tmp',
    side: { parent: 'main', parentThread: '线', branch: '前台 · 线', collected: true, resume: 'session' } };
  let openGate, reached;
  const gate = new Promise(resolve => { openGate = resolve; });
  const atHolder = new Promise(resolve => { reached = resolve; });
  const sides = createSideResume({
    manager: { get: () => ({ id: 'main' }) },
    rosterStore: { roster: [cfg], workspaces: [{ id: 'ws', displayName: '前台', workDir: '/tmp' }] },
    threads: { getThread: async () => null, writeHolder: async () => { reached(); await gate; } },
    homeBridge: null,
    sideCfgOf: id => (id === 'side-1' ? cfg : null),
    collecting: new Set(),
    commitSide: (_id, mutate) => { cfg = mutate({ ...cfg }); },
    briefingContext: async () => ({ orders: [] }),
    sendFirst: () => {},
    isIdleNow: () => false,
    armIdle: () => {},
    say: () => {},
  });
  return { sides, atHolder, openGate, claim: () => claimResumeOpening(cfg.side) };
}

test('挂在窗口上的开场：叫它的那一处还在等，接回跑完就从窗口收回交给它', async () => {
  const rig = heldRig();
  const run = rig.sides.prepare({ id: 'side-1', holdOpening: () => true, callerLeft: () => false });
  await rig.atHolder;
  rig.openGate();
  const result = await run;
  assert.ok(result.opening, '交回给叫它的那一处');
  assert.equal(rig.claim(), null, '窗口上不再挂着，不会发第二遍');
});

test('挂在窗口上的开场：叫它的那一处已经走开，开场留在窗口上等下一句认领', async () => {
  const rig = heldRig();
  const run = rig.sides.prepare({ id: 'side-1', holdOpening: () => true, callerLeft: () => true });
  await rig.atHolder;
  rig.openGate();
  const result = await run;
  assert.equal(result.opening, null, '不交给已经走开的那一处');
  assert.ok(rig.claim()?.opening, '开场挂在窗口上');
});

test('挂在窗口上的开场：挂着那会儿被先到的一句认领走了，就不再交回（开场只发一遍）；那句没发出去开场还挂着', async () => {
  const rig = heldRig();
  const run = rig.sides.prepare({ id: 'side-1', holdOpening: () => true, callerLeft: () => false });
  await rig.atHolder;
  const taken = rig.claim();
  assert.ok(taken?.opening, '先到的那句拿走了开场');
  rig.openGate();
  const result = await run;
  assert.equal(result.opening, null, '不再交回');
  taken.release();
  assert.equal(rig.claim()?.opening, taken.opening, '那句没发出去：开场还挂在窗口上');
});

test('挂在窗口上的开场：挂着那会儿被先到的一句认领并发了出去，叫它的那一处还在等也不再交回（开场只发一遍）', async () => {
  const rig = heldRig();
  const run = rig.sides.prepare({ id: 'side-1', holdOpening: () => true, callerLeft: () => false });
  await rig.atHolder;
  const taken = rig.claim();
  assert.ok(taken?.opening, '先到的那句拿走了开场');
  taken.started();
  taken.release();
  rig.openGate();
  const result = await run;
  assert.equal(result.opening, null, '开场已经跟着那句发出去了，不再交回');
  assert.equal(rig.claim(), null, '窗口上也不再挂着');
});
