'use strict';

const { assert, boot, fs, normalizeAgent, os, path, test } = require('./routes-helpers.cjs');

const MOUSE = { id: 'mouse-desk', aliases: [] };

function localRow(id, root, side = null) {
  return {
    id, displayName: id, workspace: 'desk', transport: 'local', runner: 'exec',
    exec: { command: '/bin/true' }, workDir: root, homeIdentity: { id: `home-${id}`, aliases: [] },
    ...(side ? { side } : {}),
  };
}

function sideOf(id, collected, thread = `线-${id}`) {
  return { parent: 'main', branch: thread, parentThread: thread, collected, resume: 'session' };
}

async function rig(t, collectedCount) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'collected-default-reads-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaces = [{ id: 'desk', displayName: 'Desk', workDir: root, sideLimit: 3, homeIdentity: MOUSE }];
  const raw = [
    localRow('main', root),
    localRow('awake', root, sideOf('awake', false)),
    ...Array.from({ length: collectedCount }, (_, at) => localRow(`c-${String(at).padStart(4, '0')}`, root, sideOf(`c-${at}`, true))),
  ];
  const h = await boot(t, raw.map(row => normalizeAgent(row, workspaces)),
    { workspaces, projects: [{ id: 'p', name: 'P', prefix: 'MOU' }] }, { workspaces, agents: raw });
  h.ctx.manager.sendBackgroundMessage = async () => ({ text: '' });
  return h;
}

async function ok(call, route) {
  const res = await call('GET', route);
  assert.equal(res.status, 200, `${route}: ${JSON.stringify(res.body)}`);
  return res.body;
}

async function defaultReads(call) {
  const desk = rows => rows.find(row => (row.id ?? row.workspace) === 'desk');
  return {
    sideWindows: (await ok(call, '/api/side-windows')).sides.map(row => row.id),
    workspaces: desk((await ok(call, '/api/workspaces')).workspaces).windows,
    status: Object.keys(await ok(call, '/api/agents/status')),
    roster: (await ok(call, '/api/roster')).roster.map(row => row.window),
    appRoster: (await ok(call, '/api/roster?group=app')).roster.map(row => row.window),
    recipients: (await ok(call, '/api/asks/recipients')).recipients.map(row => row.id),
    openOptions: desk((await ok(call, '/api/window-open-options')).workspaces).sideWindows.map(row => row.id),
    seats: Object.keys(await ok(call, '/api/agents/seats')),
  };
}

async function allSeatIds(call) {
  const ids = [];
  let cursor = null;
  do {
    const page = await ok(call, `/api/agents/seats?limit=200${cursor ? `&cursor=${cursor}` : ''}`);
    assert.ok(page.seats.length <= 200);
    ids.push(...page.seats.map(seat => seat.id));
    cursor = page.nextCursor;
  } while (cursor);
  return ids;
}

const AWAKE_ONLY = {
  sideWindows: ['awake'],
  workspaces: ['main', 'awake'],
  status: ['main', 'awake'],
  roster: ['main', 'awake'],
  appRoster: ['main', 'awake'],
  recipients: ['main', 'awake'],
  openOptions: ['awake'],
  seats: ['main', 'awake'],
};

const sorted = reads => Object.fromEntries(Object.entries(reads).map(([key, ids]) => [key, [...ids].sort()]));

test('收起 10 / 100 / 1000 扇：七个默认读口回的窗口一样，只有醒着的；按页读 seats 照样读得到全部', async t => {
  for (const count of [10, 100, 1000]) {
    const { call } = await rig(t, count);
    assert.deepEqual(sorted(await defaultReads(call)), sorted(AWAKE_ONLY), `${count} collected`);
    const seatIds = await allSeatIds(call);
    assert.equal(seatIds.length, count + 2, `${count} collected: paged seats reach every window`);
    assert.equal(new Set(seatIds).size, seatIds.length);
  }
});

test('window-open-options 的 threads 只回最近更新的 50 条主线，新的在前', async t => {
  const { call, ctx } = await rig(t, 0);
  const insert = ctx.store.db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder, updated_at)
    VALUES (?, 'tester', 'building', '', '', NULL, 'p', 'main', '', '', ?)`);
  for (let at = 0; at < 60; at += 1) insert.run(`主线-${String(at).padStart(2, '0')}`, `2026-11-01 00:${String(at).padStart(2, '0')}:00`);
  const threads = rows => rows.find(row => (row.id ?? row.workspace) === 'desk').threads;
  const listed = threads((await ok(call, '/api/window-open-options')).workspaces);
  const expected = Array.from({ length: 50 }, (_, at) => `主线-${String(59 - at).padStart(2, '0')}`);
  assert.deepEqual(listed.map(row => row.name), expected);
  assert.deepEqual(Object.keys(listed[0]).sort(), ['name', 'project'], 'shape unchanged');
});

test('一扇副窗在两次读之间收起、接回：默认回包跟着消失、出现，按 id 和按页两次都读得到', async t => {
  const { call, ctx } = await rig(t, 3);
  ctx.store.db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
    VALUES ('线-awake', 'desk', 'building', '', '', NULL, 'p', 'main', '', 'awake')`).run();
  const byIds = async () => (await ok(call, '/api/side-windows?ids=awake')).sides.map(row => [row.id, row.side.collected]);

  assert.equal((await call('POST', '/api/side-windows/awake/collect')).status, 200);
  assert.deepEqual(sorted(await defaultReads(call)), sorted({
    sideWindows: [], workspaces: ['main'], status: ['main'], roster: ['main'], appRoster: ['main'],
    recipients: ['main'], openOptions: [], seats: ['main'],
  }));
  assert.deepEqual(await byIds(), [['awake', true]]);
  assert.ok((await allSeatIds(call)).includes('awake'));

  const resumed = await call('POST', '/api/side-windows/awake/resume');
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.deepEqual(sorted(await defaultReads(call)), sorted(AWAKE_ONLY));
  assert.deepEqual(await byIds(), [['awake', false]]);
  assert.ok((await allSeatIds(call)).includes('awake'));
});
