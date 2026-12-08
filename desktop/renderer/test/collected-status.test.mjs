import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { failOnConsoleErrors, load, mount, act, all, text, replaceGlobal } from './dom-harness.mjs';
import { crewHarness } from './crew-harness.mjs';
import { collectedCount, sideWindowFor, windowWorkspace, workspaceWindowGroups } from '../src/sideWindows.js';
import { mainWindowsAmong } from '../src/sideDirectory.js';
import { askWindowName } from '../src/board/ask-names.js';
import { threadOwnerWindow } from '../src/projectSidebarData.js';
import { companionWindowState } from '../src/companionWindowState.js';

failOnConsoleErrors();

// The backend's default lists carry collected side windows today and leave them out once they are trimmed; the screen reads the same either way.
const worlds = [{ name: 'default lists carry collected sides', trimmed: false }, { name: 'default lists leave collected sides out', trimmed: true }];
const pageSize = 50;
const statusOf = () => ({ state: 'idle', transport: 'local', runner: 'exec', approvals: [] });
const deferred = () => Promise.withResolvers();

function sideBackend({ trimmed, collected = 2, orders = [] }) {
  const rows = new Map(), holds = new Map(), served = { sideRows: 0, statusRows: 0, workspaceRows: 0 }, unscoped = [];
  const add = (id, isCollected, at) => rows.set(id, { id, displayName: `Seat ${id}`, workspace: 'desk', mouseName: 'Desk',
    side: { parent: 'main', parentThread: '主线', branch: `线 ${id}`, collected: isCollected, ...(isCollected ? { collectedAt: at } : {}) } });
  add('awake', false);
  for (let i = 1; i <= collected; i++) add(`c${i}`, true, i);
  const isCollected = id => rows.get(id)?.side.collected === true;
  const listed = () => [...rows.values()].filter(side => !trimmed || !isCollected(side.id));
  const sideReply = (sides, extra = {}) => { served.sideRows += sides.length; return { sides: structuredClone(sides), ...extra }; };
  const collectedPage = query => {
    const below = query.has('cursor') ? Number(query.get('cursor')) : Infinity;
    const rest = [...rows.values()].filter(side => side.workspace === query.get('workspace') && isCollected(side.id) && side.side.collectedAt < below)
      .sort((a, b) => b.side.collectedAt - a.side.collectedAt);
    const page = rest.slice(0, pageSize);
    return sideReply(page, { nextCursor: rest.length > pageSize ? String(page.at(-1).side.collectedAt) : null });
  };
  const sideWindows = query => {
    if (query.has('ids')) return sideReply([...rows.values()].filter(side => query.get('ids').split(',').includes(side.id)));
    if (query.has('thread')) { const names = query.getAll('thread'); return sideReply([...rows.values()].filter(side => names.includes(side.side.parentThread) || names.includes(side.side.branch))); }
    if (query.get('collected') === '1') return collectedPage(query);
    if ([...query.keys()].length) return null;
    const count = [...rows.values()].filter(side => isCollected(side.id)).length;
    return sideReply(listed(), { queued: [], workspaces: [{ workspace: 'desk', limit: 3, awake: rows.size - count, archive: false, collectedCount: count }] });
  };
  const answer = ({ route, url, options }) => {
    const method = options.method || 'GET', id = decodeURIComponent(route.split('/')[3] || '');
    if (route === '/api/agents/status') {
      const active = url.search === '?scope=active';
      if (!active) unscoped.push(url.search);
      const ids = ['main', ...[...rows.keys()].filter(key => !active || !isCollected(key))];
      served.statusRows += ids.length;
      return Object.fromEntries(ids.map(key => [key, statusOf()]));
    }
    if (/^\/api\/agents\/[^/]+\/status$/.test(route)) { if (id !== 'main' && !rows.has(id)) return null; served.statusRows += 1; return statusOf(); }
    if (route === '/api/side-windows') return sideWindows(url.searchParams);
    if (/^\/api\/side-windows\/[^/]+\/resume$/.test(route) && method === 'POST') { rows.get(id).side = { ...rows.get(id).side, collected: false }; return { ok: true, id, resumed: true }; }
    if (route === '/api/workspaces') {
      const windows = ['main', ...listed().map(side => side.id)];
      served.workspaceRows += windows.length;
      return { workspaces: [{ id: 'desk', displayName: 'Desk', mouseName: 'Desk', windows }] };
    }
    if (route === '/api/agents/seats') return Object.fromEntries(['main', ...listed().map(side => side.id)].map(key => [key, { id: key, workspace: 'desk', displayName: rows.get(key)?.displayName || 'Main', runner: 'exec' }]));
    if (/^\/api\/agents\/[^/]+\/seat$/.test(route)) return { displayName: rows.get(id)?.displayName || 'Main', runner: 'exec' };
    if (route === '/api/orders') return orders;
    if (/^\/api\/agent\/[^/]+\/history$/.test(route)) return { messages: [] };
    if (/^\/api\/agent\/[^/]+\/turn$/.test(route)) return { server: 'fixture-local', seq: 0, turn: null };
    if (/^\/api\/agent\/[^/]+\/rounds$/.test(route)) return { rounds: [], next: null };
    if (/^\/api\/agents\/[^/]+\/sessions$/.test(route)) return { sessions: [] };
    if (/^\/api\/agents\/[^/]+\/rounds$/.test(route)) return { rounds: [] };
    return undefined;
  };
  return {
    served, unscoped, rows,
    collect(id) { rows.get(id).side = { ...rows.get(id).side, collected: true, collectedAt: 10_000 }; },
    resume(id) { rows.get(id).side = { ...rows.get(id).side, collected: false }; },
    rename(id, name) { rows.get(id).displayName = name; },
    // The answer is taken when the request arrives and delivered once released: an old read still on its way.
    hold(path) { const gate = deferred(); holds.set(path, gate); return gate; },
    async reply(request) {
      const value = answer(request);
      if (value === undefined) return undefined;
      const gate = holds.get(request.route + request.url.search);
      if (gate) { holds.delete(request.route + request.url.search); await gate.promise; }
      return value === null ? Response.json({ error: 'not found' }, { status: 404 }) : Response.json(value);
    },
  };
}

const desk = crew => crew.workspaces.find(workspace => workspace.id === 'desk');
const groups = crew => workspaceWindowGroups(desk(crew), crew.agents, crew.sideWindows);
const ids = rows => rows.map(row => row.id);
const sideReads = (h, from = 0) => h.requests.slice(from).filter(request => request.route === '/api/side-windows').map(request => request.url.search);

async function start(t, world, options = {}) {
  const backend = sideBackend({ trimmed: world.trimmed, ...options });
  const h = await crewHarness(t, { reply: request => backend.reply(request), active: options.active ?? null });
  return { h, backend };
}

for (const world of worlds) {
  test(`${world.name}: startup and polls read active status only; the collected count is the backend's`, async t => {
    const { h, backend } = await start(t, world);
    await h.poll();
    assert.deepEqual(backend.unscoped, [], 'every status read asks for scope=active');
    assert.equal(collectedCount(h.crew().sideWindowWorkspaces, 'desk'), 2);
    assert.deepEqual(ids(groups(h.crew()).awake), ['main', 'awake']);
    assert.deepEqual(groups(h.crew()).collected, []);
    assert.equal(sideReads(h).some(search => search.includes('collected=1')), false, 'nothing pages collected sides until the group is opened');
  });

  test(`${world.name}: a selected collected side is read by id, keeps its workspace and stays collected across polls`, async t => {
    const { h } = await start(t, world, { active: 'c1' });
    await h.poll();
    const side = sideWindowFor(h.crew().sideWindows, 'c1');
    assert.equal(side.side.collected, true);
    assert.equal(side.displayName, 'Seat c1');
    assert.ok(h.crew().agents.c1);
    assert.equal(windowWorkspace(h.crew().workspaces, h.crew().sideWindows, 'c1').id, 'desk');
    assert.equal(sideReads(h).filter(search => search === '?ids=c1').length, 1, 'read once, not again on the poll');
  });

  test(`${world.name}: names for unseen ids are read in batches of at most 200 and never twice`, async t => {
    const orders = Array.from({ length: 250 }, (_, i) => ({ id: `ORD-${i}`, title: 'order', status: 'in_progress', assignee: `c${i + 1}` }));
    orders.push({ id: 'ORD-ghost', title: 'order', status: 'in_progress', assignee: 'ghost' });
    const { h } = await start(t, world, { collected: 250, orders });
    await h.poll();
    const reads = sideReads(h).filter(search => search.startsWith('?ids='));
    const asked = reads.flatMap(search => decodeURIComponent(search.slice(5)).split(','));
    assert.ok(reads.every(search => search.slice(5).split(',').length <= 200));
    assert.equal(new Set(asked).size, asked.length, 'no id is asked twice');
    assert.ok(asked.includes('ghost'));
    assert.equal(sideWindowFor(h.crew().sideWindows, 'c250').displayName, 'Seat c250');
    const before = h.requests.length;
    await h.poll();
    assert.deepEqual(sideReads(h, before).filter(search => search.startsWith('?ids=')), []);
  });

  test(`${world.name}: a thread named on an order reads the collected sides under it`, async t => {
    const { h } = await start(t, world, { orders: [{ id: 'ORD-1', title: 'order', status: 'in_progress', thread: '线 c2' }] });
    assert.ok(sideReads(h).includes(`?thread=${encodeURIComponent('线 c2')}`));
    assert.equal(sideWindowFor(h.crew().sideWindows, 'c2').side.collected, true);
    assert.deepEqual(groups(h.crew()).awake.map(row => row.id).includes('c2'), false);
  });

  test(`${world.name}: main windows are the workspace windows that are not side windows`, async t => {
    const { h } = await start(t, world);
    assert.deepEqual(await mainWindowsAmong(h.crew().api, desk(h.crew()).windows, h.crew().sideWindows), ['main']);
  });

  test(`${world.name}: the thread owner and the companion see one main window, never a collected side`, async t => {
    const { h } = await start(t, world);
    const crew = h.crew();
    const owner = threadOwnerWindow({ owner: 'Desk' }, crew.workspaces, crew.agents, crew.sideWindows);
    assert.equal(owner.id, 'main');
    assert.equal(companionWindowState({ workspace: { ...desk(crew), activeMain: 'main' }, agents: crew.agents, sides: crew.sideWindows, id: 'main' }), null, 'one main window has no companion label');
  });

  test(`${world.name}: resuming the selected side rereads sides, status and workspaces and never drops it in between`, async t => {
    const { h, backend } = await start(t, world, { active: 'c1' });
    const before = h.requests.length, list = backend.hold('/api/side-windows');
    let resumed;
    await h.run(() => { resumed = h.crew().resumeSideWindow('c1'); });
    assert.ok(h.crew().agents.c1, 'still a row while the follow-up reads are out');
    assert.equal(sideWindowFor(h.crew().sideWindows, 'c1').side.collected, false);
    list.resolve(); await h.run(() => resumed);
    const after = h.requests.slice(before).map(request => request.route + request.url.search);
    for (const read of ['/api/side-windows', '/api/agents/status?scope=active', '/api/workspaces']) assert.ok(after.includes(read), read);
    assert.ok(ids(groups(h.crew()).awake).includes('c1'));
    assert.equal(collectedCount(h.crew().sideWindowWorkspaces, 'desk'), 1);
  });

  test(`${world.name}: a selected collected side called back by another window turns ordinary without losing its row`, async t => {
    const { h, backend } = await start(t, world, { active: 'c1' });
    assert.equal(sideWindowFor(h.crew().sideWindows, 'c1').side.collected, true);
    backend.resume('c1');
    await h.poll();
    assert.equal(sideWindowFor(h.crew().sideWindows, 'c1').side.collected, false);
    assert.ok(h.crew().agents.c1);
    assert.ok(ids(groups(h.crew()).awake).includes('c1'));
  });

  test(`${world.name}: an id read still on its way when the side is resumed is not taken`, async t => {
    const backend = sideBackend({ trimmed: world.trimmed });
    const held = backend.hold('/api/side-windows?ids=c1');
    const h = await crewHarness(t, { reply: request => backend.reply(request), active: 'c1' });
    await h.call(crew => crew.resumeSideWindow('c1'));
    held.resolve(); await h.run();
    assert.equal(sideWindowFor(h.crew().sideWindows, 'c1').side.collected, false);
  });

  test(`${world.name}: a thread read still on its way when a side is collected is not taken`, async t => {
    const { h, backend } = await start(t, world);
    const held = backend.hold(`/api/side-windows?thread=${encodeURIComponent('线 awake')}`);
    await h.run(() => h.crew().sideDirectory.want({ threads: ['线 awake'] }));
    backend.collect('awake');
    await h.poll();
    held.resolve(); await h.run();
    assert.equal(sideWindowFor(h.crew().sideWindows, 'awake').side.collected, true);
  });

  test(`${world.name}: a read from the previous device client does not write its names into the next`, async t => {
    const { h, backend } = await start(t, world);
    const held = backend.hold('/api/side-windows?ids=c1');
    await h.run(() => h.crew().sideDirectory.want({ ids: ['c1'] }));
    backend.rename('c1', 'Seat c1 · new');
    await h.replaceClient();
    await h.run(() => h.crew().sideDirectory.want({ ids: ['c1'] }));
    held.resolve(); await h.run();
    assert.equal(sideWindowFor(h.crew().sideWindows, 'c1').displayName, 'Seat c1 · new');
  });

  test(`${world.name}: changing the selection drops the old selection's read still on its way`, async t => {
    const { h, backend } = await start(t, world);
    const held = backend.hold('/api/side-windows?ids=c1');
    await h.activate('c1');
    await h.activate('awake');
    held.resolve(); await h.run();
    assert.equal(sideWindowFor(h.crew().sideWindows, 'awake').side.collected, false);
    assert.equal(sideWindowFor(h.crew().sideWindows, 'c1'), null);
    await h.activate('c1');
    assert.equal(sideWindowFor(h.crew().sideWindows, 'c1').side.collected, true);
  });

  test(`${world.name}: after the same device client reconnects, held rows are reread and a read cut off on the way is sent again`, async t => {
    const { h, backend } = await start(t, world, { active: 'c1' });
    backend.rename('c1', 'Seat c1 · new');
    const held = backend.hold('/api/side-windows?ids=c2');
    await h.activate('c2');
    await h.roster({ name: 'local again' });
    held.resolve(); await h.run();
    assert.equal(sideWindowFor(h.crew().sideWindows, 'c1').displayName, 'Seat c1 · new');
    assert.equal(sideWindowFor(h.crew().sideWindows, 'c2').side.collected, true);
  });

  test(`${world.name}: a side selected after the same device client reconnects is read by id`, async t => {
    const { h } = await start(t, world);
    await h.roster({ name: 'local again' });
    await h.activate('c2');
    assert.equal(sideWindowFor(h.crew().sideWindows, 'c2').side.collected, true);
  });

  test(`${world.name}: a reply sent to a collected side that did not ask keeps its name in the notes and the reply list`, async t => {
    const { h } = await start(t, world);
    const ask = { id: 7, text: '要不要？', thread: '主线', project: 'desk', asked_at: '2026-12-01T00:00:00Z', state: 'replied', asked_by: 'main', asker: { window: 'main', name: 'Main' }, reply: { to: 'c1', cc: ['c2'], text: '好' } };
    const recipients = [{ id: 'main', name: 'Main' }, { id: 'awake', name: 'Seat awake' }];
    const submit = load('useSubmit.js', 'useSubmitEach'), Pending = load('board/BoardPending.jsx'), Reply = load('board/AskReplyDialog.jsx');
    const Board = ({ crew }) => React.createElement(React.Fragment, null,
      React.createElement(Pending, { api: async () => ({}), items: [ask], recipients, sideWindows: crew.sideWindows, sideDirectory: crew.sideDirectory, undelivered: { 7: ['c2'] }, submit: submit(), onReply() {} }),
      React.createElement(Reply, { api: async () => ({ recipients }), ask, sideWindows: crew.sideWindows, submit: submit(), onClose() {} }));
    const view = await mount(React.createElement(Board, { crew: h.crew() }));
    t.after(view.unmount);
    await h.run(); await view.rerender(React.createElement(Board, { crew: h.crew() })); await h.run();
    const shown = text(view.container);
    assert.match(shown, /等 Seat c1 收/);
    assert.match(shown, /抄送 Seat c2/);
    assert.match(shown, /没递到：Seat c2/);
    assert.deepEqual(all(view.container, '.ask-reply select option').map(node => node.value).filter(Boolean).toSorted(), ['awake', 'c1', 'c2', 'main']);
    assert.equal(askWindowName(ask, 'c1', recipients, []), 'c1', 'without the side read the id is all there is');
  });

  test(`${world.name}: the share dialog lists awake and known windows and pages no collected sides`, async t => {
    const { h } = await start(t, world, { collected: 1000, active: 'c1' });
    const Share = load('board/ThreadShareDialog.jsx');
    const element = () => {
      const crew = h.crew();
      return React.createElement(Share, { thread: { name: '主线' }, client: h.client(), agents: crew.agents, workspaces: crew.workspaces, sideWindows: crew.sideWindows, connected: true, onSend: async () => true, onClose() {} });
    };
    const view = await mount(element());
    t.after(view.unmount);
    await h.run(); await view.rerender(element()); await h.run();
    assert.equal(sideReads(h).some(search => search.includes('collected=1')), false);
    const options = all(view.container, '#thread-share-window option').filter(node => node.value);
    assert.deepEqual(options.map(node => node.value).toSorted(), ['awake', 'c1', 'main']);
    assert.equal(text(options.find(node => node.value === 'c1')), 'Desk · Desk · 主线');
  });
}

test('the side rows and status rows read at startup and on a poll grow with awake windows only', async t => {
  for (const world of worlds) {
    const counts = [];
    for (const collected of [10, 100, 1000]) {
      const { h, backend } = await start(t, world, { collected });
      await h.poll();
      counts.push({ ...backend.served });
    }
    assert.equal(new Set(counts.map(count => count.statusRows)).size, 1, `${world.name}: status rows ${JSON.stringify(counts)}`);
    if (world.trimmed) assert.equal(new Set(counts.map(count => count.sideRows)).size, 1, `side rows ${JSON.stringify(counts)}`);
    if (world.trimmed) assert.equal(new Set(counts.map(count => count.workspaceRows)).size, 1, `workspace rows ${JSON.stringify(counts)}`);
    else assert.ok(counts[2].workspaceRows > counts[0].workspaceRows, `today's workspace list still grows: ${JSON.stringify(counts)}`);
  }
});

const CollectedSideWindows = load('CollectedSideWindows.jsx'), CollectedSidePages = load('CollectedSidePages.jsx');

async function collectedGroup(t, world, collected) {
  const { h, backend } = await start(t, world, { collected });
  const row = ({ id }) => React.createElement('div', { key: id, 'data-row': id }, id);
  const element = () => {
    const crew = h.crew(), count = collectedCount(crew.sideWindowWorkspaces, 'desk');
    return React.createElement(CollectedSideWindows, { count }, React.createElement(CollectedSidePages, { api: crew.api, directory: crew.sideDirectory, workspace: 'desk', count, agents: crew.agents, sides: crew.sideWindows, renderRow: row }));
  };
  const watching = new Set();
  replaceGlobal(t, 'IntersectionObserver', class {
    constructor(callback) { this.callback = callback; }
    observe() { watching.add(this); }
    disconnect() { watching.delete(this); }
  });
  const view = await mount(element());
  t.after(view.unmount);
  const refresh = async () => { await h.run(); await view.rerender(element()); await h.run(); };
  const shown = () => all(view.container, '[data-row]').map(node => node.dataset.row);
  const toggle = async () => { await act(async () => view.container.querySelector('.collected-side-toggle').click()); await refresh(); };
  const scrollToEnd = async () => { await act(async () => { for (const observer of [...watching]) observer.callback([{ isIntersecting: true }]); }); await refresh(); };
  return { h, backend, view, refresh, shown, toggle, scrollToEnd };
}

for (const world of worlds) {
  test(`${world.name}: opening the collected group reads one page, newest collected first; the next page follows its cursor`, async t => {
    const g = await collectedGroup(t, world, 120);
    assert.equal(text(g.view.container.querySelector('.collected-side-toggle')), '已收起 · 120');
    const before = g.h.requests.length;
    await g.toggle();
    assert.deepEqual(sideReads(g.h, before).filter(search => search.includes('collected=1')), ['?collected=1&workspace=desk']);
    assert.equal(g.shown().length, pageSize);
    assert.equal(g.shown()[0], 'c120');
    await g.scrollToEnd();
    assert.equal(g.shown().length, 100);
    assert.equal(g.shown()[50], 'c70');
  });

  test(`${world.name}: resuming a first-page side after reading page two moves it to the awake group without gaps or repeats`, async t => {
    const g = await collectedGroup(t, world, 120);
    await g.toggle();
    await g.scrollToEnd();
    await g.h.call(crew => crew.resumeSideWindow('c110'));
    await g.refresh();
    assert.equal(g.shown().includes('c110'), false);
    assert.ok(ids(groups(g.h.crew()).awake).includes('c110'));
    assert.equal(new Set(g.shown()).size, g.shown().length);
    await g.scrollToEnd();
    assert.deepEqual(g.shown().toSorted(), Array.from({ length: 120 }, (_, i) => `c${i + 1}`).filter(id => id !== 'c110').toSorted());
  });

  test(`${world.name}: a first page still on its way when another side is collected is replaced by the reread`, async t => {
    const g = await collectedGroup(t, world, 3);
    const held = g.backend.hold('/api/side-windows?collected=1&workspace=desk');
    await g.toggle();
    g.backend.collect('awake');
    await g.h.poll(); await g.refresh();
    held.resolve(); await g.refresh();
    assert.deepEqual(g.shown(), ['awake', 'c3', 'c2', 'c1']);
  });

  test(`${world.name}: a page still on its way when the group is closed and opened again is not taken`, async t => {
    const g = await collectedGroup(t, world, 3);
    const held = g.backend.hold('/api/side-windows?collected=1&workspace=desk');
    await g.toggle();
    await g.toggle();
    g.backend.resume('c3');
    await g.toggle();
    held.resolve(); await g.refresh();
    assert.deepEqual(g.shown(), ['c2', 'c1']);
  });
}
