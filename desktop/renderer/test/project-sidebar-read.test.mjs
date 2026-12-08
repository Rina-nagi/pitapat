import test from 'node:test';
import assert from 'node:assert/strict';
import { act, failOnConsoleErrors, load, mountHook, settled } from './dom-harness.mjs';
import { threadReads, wholeReads } from './thread-reads-fake.mjs';

failOnConsoleErrors();
const useProjectSidebar = load('useProjectSidebar.js');
const gate = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

const clocks = new WeakMap();
function clock(t) {
  if (clocks.has(t)) return clocks.get(t);
  const intervals = new Map(), timeouts = []; let serial = 0;
  t.mock.method(globalThis, 'setInterval', fn => { intervals.set(++serial, fn); return serial; });
  t.mock.method(globalThis, 'clearInterval', id => { intervals.delete(id); });
  t.mock.method(AbortSignal, 'timeout', ms => { assert.equal(ms, 10000); const timer = new AbortController(); timeouts.push(() => timer.abort()); return timer.signal; });
  const time = { tick: () => act(async () => { [...intervals.values()].forEach(fn => fn()); }), expire: () => act(async () => { timeouts.forEach(fn => fn()); }) };
  clocks.set(t, time); return time;
}
async function harness(t, api, enabled = true) {
  let revision = 0;
  const time = clock(t), client = { api, revision: () => revision };
  const hook = await mountHook(({ device, enabled }) => useProjectSidebar(device, enabled), { device: client, enabled });
  t.after(hook.unmount);
  return {
    ...time,
    get data() { return hook.current; },
    show: (enabled = true, device = client) => hook.rerender({ enabled, device }),
    reconnect() { revision++; },
  };
}
const MAINS = '/api/threads?kind=main&status=building,discussing&limit=50';
const DATA = { threads: [{ name: '线', kind: 'main', project: 'p', status: 'building' }] };
const page = names => ({ threads: names.map(name => ({ name })), nextCursor: null });
const reply = route => route.startsWith('/api/projects') ? [{ id: 'p', name: '项目' }, { id: 'archived', archived: true }]
  : route === '/api/asks' ? { asks: [] } : threadReads(DATA, route);

test('initial tab reads only mains, caches across leaving and re-entering, and reads branches only on expansion', async t => {
  const calls = [];
  const h = await harness(t, async route => { calls.push(route); return reply(route); }, false);
  await settled(); assert.deepEqual(calls, []);
  await h.show(); await settled();
  assert.deepEqual(calls, ['/api/projects?archived=all', MAINS, '/api/asks']);
  assert.equal(h.data.projects.items.length, 1); assert.equal(h.data.writable, true);
  const data = h.data; await act(async () => { data.loadBranches('线'); data.loadBranches('线'); }); await settled();
  assert.equal(calls.filter(route => route.includes('parent=')).length, 1);
  assert.match(calls.at(-1), /kind=branch&parent=.*&limit=50$/); assert.equal(h.data.branches['线'].loaded, true);
  await h.show(false); await h.show(); assert.equal(h.data.threads.items[0].name, '线');
  await settled(); assert.equal(h.data.threads.items[0].name, '线');
  assert.deepEqual(wholeReads(calls), []);
});

test('409 is the only project fallback: bare list stays readable and cannot create; other failures do not invent empty projects', async t => {
  const calls = [];
  const h = await harness(t, async route => { calls.push(route); if (route === '/api/projects?archived=all') throw Object.assign(Error('只读'), { status: 409 }); return reply(route); });
  await settled();
  assert.equal(h.data.writable, false); assert.equal(h.data.projects.loaded, true); assert.equal(calls.includes('/api/projects'), true);
  const bad = await harness(t, async route => { if (route.startsWith('/api/projects')) throw Object.assign(Error('拒绝访问'), { status: 403 }); return reply(route); });
  await settled(); assert.equal(bad.data.projects.loaded, false); assert.match(bad.data.projects.error, /项目没取到/);
});

test('hung requests stop at the time limit with a retry, while retained reads remain visible', async t => {
  let fail = false;
  const h = await harness(t, route => fail ? new Promise(() => {}) : Promise.resolve(reply(route)));
  await settled(); fail = true; await h.tick(); await h.expire(); await settled();
  assert.match(h.data.threads.error, /10 秒没回/); assert.equal(h.data.threads.loading, false); assert.equal(h.data.threads.items[0].name, '线');
  fail = false; await act(async () => { h.data.retry(); }); await settled(); assert.equal(h.data.threads.error, '');
});

test('late old read cannot replace a newer refresh or a newly created project', async t => {
  const old = gate(); let first = true;
  const h = await harness(t, route => route === MAINS && first ? old.promise : Promise.resolve(reply(route)));
  await settled(); first = false; await h.tick(); await settled(); await act(async () => { old.resolve(page(['过期线'])); }); await settled();
  assert.equal(h.data.threads.items[0].name, '线');
  const project = gate(); let slow = false;
  const j = await harness(t, route => route.startsWith('/api/projects') && slow ? project.promise : Promise.resolve(reply(route)));
  await settled(); slow = true; await j.tick(); await act(async () => { j.data.created({ id: 'new', name: '刚建的' }); project.resolve(reply('/api/projects')); }); await settled();
  assert.equal(j.data.projects.items.at(-1).id, 'new'); assert.equal(j.data.focusProject, 'new');
});

test('project creation publishes its receipt and focus while sidebar reads pause, and keeps them on resume', async t => {
  const written = gate(), resumed = gate(); let paused = false, posts = 0;
  const api = async (route, options) => {
    if (options?.method === 'POST') { posts++; return written.promise; }
    if (paused && route.startsWith('/api/projects')) return resumed.promise;
    return reply(route);
  };
  const h = await harness(t, api);
  await settled(); const before = h.data; assert.equal(before.writable, true);
  const saving = api('/api/projects', { method: 'POST' }).then(before.created);
  paused = true; await h.show(false);
  const project = { id: 'new', name: '刚建的' };
  await act(async () => { written.resolve(project); await saving; });
  assert.equal(h.data.projects.items.at(-1)?.id, project.id);
  assert.equal(h.data.focusProject, project.id);
  await h.show(); await settled();
  assert.equal(h.data.projects.items.at(-1)?.id, project.id);
  assert.equal(h.data.focusProject, project.id);
  await act(async () => { resumed.resolve([...reply('/api/projects'), project]); }); await settled();
  assert.equal(h.data.projects.items.filter(item => item.id === project.id).length, 1);
  assert.equal(posts, 1);
  const other = { api: async route => reply(route), revision: () => 0 };
  await h.show(false, other); await act(async () => { before.created(project); });
  assert.equal(h.data.focusProject, null);
  assert.equal(h.data.projects.items.length, 0);
});

test('retrying list failures never leaves an already expanded branch spinning after cancelling its old read', async t => {
  let slow = true;
  const h = await harness(t, route => route.includes('parent=') && slow ? new Promise(() => {}) : Promise.resolve(reply(route)));
  await settled(); await act(async () => { h.data.loadBranches('线'); h.data.retry(); }); await settled();
  assert.equal(h.data.branches['线'].loading, false); assert.match(h.data.branches['线'].error, /重试/);
  slow = false; await act(async () => { h.data.loadBranches('线'); }); await settled(); assert.equal(h.data.branches['线'].loaded, true);
});

test('an old project branch reply cannot overwrite the branch after leaving and reopening the sidebar', async t => {
  const first = gate(); let branchReads = 0;
  const h = await harness(t, route => !route.includes('parent=') ? Promise.resolve(reply(route)) : ++branchReads === 1 ? first.promise : Promise.resolve(page(['当前分支'])));
  await settled(); await act(async () => { h.data.loadBranches('线'); });
  await h.show(false); await h.show(); await act(async () => { h.data.loadBranches('线'); }); await settled();
  assert.equal(h.data.branches['线'].items[0].name, '当前分支');
  await act(async () => { first.resolve(page(['迟到的分支'])); }); await settled();
  assert.equal(h.data.branches['线'].items[0].name, '当前分支');
});

test('disconnect and device revision invalidate outstanding reads including branch next steps', async t => {
  const old = gate(); let slow = false;
  const h = await harness(t, route => slow ? old.promise : Promise.resolve(reply(route)));
  await settled(); slow = true; await act(async () => { h.data.loadBranches('线'); }); await h.show(false); await act(async () => { old.resolve(page(['过期分支'])); }); await settled();
  assert.equal(h.data.branches['线'].loaded, false);
  slow = false; h.reconnect(); await h.show(); await settled(); assert.equal(h.data.threads.items[0].name, '线');
});

test('sidebar mains page by 50: two 「再看」 reach all 120 once each; a ten-second poll after the third page keeps them and puts a new line first', async t => {
  const data = { threads: Array.from({ length: 120 }, (_, i) => ({ name: `线 ${i}`, kind: 'main', project: 'p', status: 'building', updated_at: String(5000 - i) })) };
  const calls = [];
  const h = await harness(t, async route => { calls.push(route); return route.startsWith('/api/projects') || route === '/api/asks' ? reply(route) : threadReads(data, route); });
  await settled();
  const names = () => h.data.threads.items.map(row => row.name);
  assert.equal(names().length, 50); assert.notEqual(h.data.threads.nextCursor, null);
  await act(async () => { h.data.moreThreads(); }); await settled();
  await act(async () => { h.data.moreThreads(); }); await settled();
  assert.equal(names().length, 120); assert.equal(new Set(names()).size, 120); assert.equal(h.data.threads.nextCursor, null);
  assert.ok(calls.filter(route => route.startsWith(`${MAINS}&cursor=`)).length === 2);
  data.threads.push({ name: '新线', kind: 'main', project: 'p', status: 'building', updated_at: '9999' });
  await h.tick(); await settled();
  assert.equal(names()[0], '新线'); assert.equal(names().length, 121); assert.equal(new Set(names()).size, 121);
});
