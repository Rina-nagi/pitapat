import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { messageIdentity, WindowAvatarCache } from '../src/profileActions.js';
import { localClient } from './device-fixture.mjs';
import { button, click, dispatch, failOnConsoleErrors, replaceGlobal, submit, text, type } from './dom-harness.mjs';
import { appHarness } from './app-harness.mjs';
import { avatarInitial } from './avatar-initial.mjs';

failOnConsoleErrors();
const rev = text => createHash('sha256').update(text).digest('hex');

test('all identity surfaces derive renamed labels and the same avatar URL from the shared crew', async t => {
  const made = [];
  t.mock.method(URL, 'createObjectURL', blob => { made.push(blob); return `blob:crew-avatar-${made.length}`; });
  t.mock.method(URL, 'revokeObjectURL', () => {});
  const h = await appHarness(t, { names: { local: 'Old' }, reply: ({ id, route, options }) => {
    if (id !== 'local' || (options.method || 'GET') !== 'GET') return;
    if (route === '/api/agents/x/avatar') return new Response(new Blob(['crew PNG']), { headers: { 'Content-Type': 'image/png' } });
    if (route === '/api/group/history') return Response.json({ messages: [{ id: 1, role: 'assistant', content: 'Before rename', ts: '2026-01-01T00:00:00Z', metadata: JSON.stringify({ sender: 'x', displayName: 'Old' }) }] });
  } });
  const app = h.app('local');
  const row = () => document.querySelector('[data-sidebar-device="local"] .window-row[data-window="x"]');
  const header = () => app.querySelector('header.conversation-header');
  const avatarOf = node => node.querySelector('.avatar-image').getAttribute('src');
  const crewAvatar = () => `blob:crew-avatar-${made.length}`;
  await h.chooseWindow('local');
  for (const node of [header(), row()]) assert.match(text(node), /Old/, 'header and row show the old name before the rename');
  await click(button(header(), '修改Old的名字'));
  await type(header().querySelector('input'), 'Renamed');
  await submit(header().querySelector('form')); await h.settle();
  assert.equal(await made.at(-1).text(), 'crew PNG');
  const conversationSurfaces = { header: header(), row: row() };
  for (const [surface, node] of Object.entries(conversationSurfaces)) {
    assert.match(text(node), /Renamed/, `${surface} shows the renamed label`);
    assert.doesNotMatch(node.innerHTML, /Old/, `${surface} drops the old label`);
    assert.equal(avatarOf(node), crewAvatar(), `${surface} shows the crew avatar URL`);
  }
  await click(button(app, 'group')); await h.settle();
  await click(document.querySelector('[data-sidebar-device="local"] button.session')); await h.settle();
  const members = app.querySelector('.group-heading .group-members [data-member="x"]');
  const message = [...app.querySelectorAll('.conversation-surface article.chat-message')].find(node => /Before rename/.test(node.textContent));
  for (const [surface, node] of Object.entries({ members, message })) {
    assert.ok(node, `${surface} is on screen`);
    assert.match(text(node), /Renamed/, `${surface} shows the renamed label`);
    assert.doesNotMatch(node.innerHTML, /Old/, `${surface} drops the old label`);
    assert.equal(avatarOf(node), crewAvatar(), `${surface} shows the crew avatar URL`);
  }
  const agents = { one: { displayName: 'Renamed' } }, avatars = {};
  assert.equal(messageIdentity({ role: 'user' }, { agents, avatars, profile: { name: 'Human', avatar: 'data:human' } }).name, 'Human');
  assert.equal(messageIdentity({ role: 'system', name: 'System' }, { agents, avatars }).name, 'System');
  assert.equal(avatarInitial(messageIdentity({ role: 'assistant', windowId: 'one' }, { agents, avatars }).avatar), 'R', 'a window without its own avatar shows the initial of its shown name, not its id');
});

test('avatar invalidation during a pending read discards old bytes and performs only one fresh fetch', async () => {
  const gates = []; const created = [], revoked = [], updates = [];
  const cache = new WindowAvatarCache(value => updates.push(value), () => new Promise(resolve => gates.push(resolve)), { createObjectURL(blob) { created.push(blob); return 'blob:'+created.length; }, revokeObjectURL(url) { revoked.push(url); } });
  cache.sync(['one']); const first = cache.load('one'); assert.equal(cache.load('one'), first); cache.load('one', true);
  gates.shift()(new Blob(['old'])); await new Promise(resolve => setImmediate(resolve)); assert.equal(created.length, 0); assert.equal(gates.length, 1);
  gates.shift()(new Blob(['fresh'])); await first; assert.equal(created.length, 1); assert.equal(updates.at(-1).one, 'blob:1');
  cache.sync([]); assert.deepEqual(revoked, ['blob:1']);
});

test('versioned avatar reads are deduplicated, failed revisions retry and null clears without a download', async () => {
  let fail = false, reads = 0; const updates = [], revoked = [];
  const cache = new WindowAvatarCache(value => updates.push(value), async () => { reads++; if (fail) throw Error('offline'); return new Blob([String(reads)]); }, { createObjectURL: () => `blob:${reads}`, revokeObjectURL: url => revoked.push(url) });
  cache.sync(['one']); await cache.load('one', false, 'r1');
  await cache.load('one', false, 'r1'); cache.invalidate(); await cache.load('one', false, 'r1');
  assert.equal(reads, 1); assert.equal(updates.at(-1).one, 'blob:1');
  fail = true; await assert.rejects(cache.load('one', false, 'r2'), /offline/); assert.equal(updates.at(-1).one, 'blob:1');
  fail = false; await cache.load('one', false, 'r2'); assert.equal(reads, 3); assert.equal(updates.at(-1).one, 'blob:3'); assert.deepEqual(revoked, ['blob:1']);
  await cache.load('one', false, null); await cache.load('one', false, null);
  assert.equal(reads, 3); assert.equal(updates.at(-1).one, undefined); assert.deepEqual(revoked, ['blob:1', 'blob:3']); cache.dispose();
});

test('revision changes during an avatar read discard old bytes and deletion cannot resurrect an old URL', async () => {
  const gates = [], made = [], revoked = [], updates = [];
  const cache = new WindowAvatarCache(value => updates.push(value), () => new Promise(resolve => gates.push(resolve)), { createObjectURL(blob) { made.push(blob); return `blob:${made.length}`; }, revokeObjectURL: url => revoked.push(url) });
  cache.sync(['one']); const pending = cache.load('one', false, 'r1');
  assert.equal(cache.load('one', false, 'r2'), pending);
  gates.shift()(new Blob(['old'])); await new Promise(resolve => setImmediate(resolve)); assert.equal(made.length, 0); assert.equal(gates.length, 1);
  gates.shift()(new Blob(['new'])); await pending; assert.equal(await made[0].text(), 'new');
  const late = cache.load('one', false, 'r3'); await cache.load('one', false, null); assert.equal(updates.at(-1).one, undefined);
  gates.shift()(new Blob(['late'])); await late;
  assert.equal(made.length, 1); assert.equal(gates.length, 0); assert.deepEqual(revoked, ['blob:1']); assert.equal(updates.at(-1).one, undefined); cache.dispose();
});

test('windows on one avatar revision share a single read while each owns and releases its own URL', async () => {
  const gates = [], made = [], revoked = [], updates = []; let fail = false;
  const cache = new WindowAvatarCache(value => updates.push(value), () => fail ? Promise.reject(Error('offline')) : new Promise(resolve => gates.push(resolve)), { createObjectURL(blob) { made.push(blob); return `blob:${made.length}`; }, revokeObjectURL: url => revoked.push(url) });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  cache.sync(['one', 'two', 'three']); const first = ['one', 'two', 'three'].map(id => cache.load(id, false, rev('first')));
  assert.equal(gates.length, 1); gates.shift()(new Blob(['first'])); await Promise.all(first);
  assert.deepEqual(['one', 'two', 'three'].map(id => updates.at(-1)[id]), ['blob:1', 'blob:2', 'blob:3']); assert.ok(made.every(blob => blob === made[0]));
  cache.sync(['one', 'two']); assert.deepEqual(revoked, ['blob:3']); assert.equal(updates.at(-1).one, 'blob:1');
  fail = true; await assert.rejects(cache.load('one', false, rev('second')), /offline/); assert.equal(updates.at(-1).one, 'blob:1'); fail = false;
  const second = ['one', 'two'].map(id => cache.load(id, false, rev('second')));
  assert.equal(gates.length, 1); gates.shift()(new Blob(['second'])); await Promise.all(second);
  assert.equal(made.length, 5); assert.equal(await made[4].text(), 'second'); assert.deepEqual(revoked, ['blob:3', 'blob:1', 'blob:2']);
  cache.sync(['one', 'two', 'four']); const back = cache.load('four', false, rev('first')); assert.equal(gates.length, 1);
  gates.shift()(new Blob(['first'])); await back; assert.equal(await made[5].text(), 'first');
  const third = ['one', 'two'].map(id => cache.load(id, false, rev('fresh')));
  assert.equal(gates.length, 1); cache.invalidate(); gates.shift()(new Blob(['stale'])); await settle(); await settle();
  assert.equal(made.length, 6); assert.equal(gates.length, 1); gates.shift()(new Blob(['fresh'])); await Promise.all(third);
  assert.equal(made.length, 8); assert.equal(await made[7].text(), 'fresh'); assert.equal(gates.length, 0); cache.dispose();
});

test('a window whose versioned read found nothing reads again on the next load, and waiters read their own', async () => {
  const gates = [], made = [], updates = [];
  const cache = new WindowAvatarCache(value => updates.push(value), id => new Promise(resolve => gates.push({ id, resolve })), { createObjectURL(blob) { made.push(blob); return `blob:${made.length}`; }, revokeObjectURL() {} });
  cache.sync(['one', 'two']); const first = ['one', 'two'].map(id => cache.load(id, false, rev('ready')));
  assert.deepEqual(gates.map(gate => gate.id), ['one']); gates.shift().resolve(null);
  await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(gates.map(gate => gate.id), ['two']); gates.shift().resolve(new Blob(['ready'])); await Promise.all(first);
  assert.equal(updates.at(-1).one, undefined); assert.equal(updates.at(-1).two, 'blob:1');
  const again = cache.load('one', false, rev('ready')); assert.deepEqual(gates.map(gate => gate.id), ['one']);
  gates.shift().resolve(new Blob(['ready'])); await again; assert.equal(updates.at(-1).one, 'blob:2'); assert.equal(await made[1].text(), 'ready');
  await cache.load('one', false, rev('ready')); assert.equal(gates.length, 0); cache.dispose();
});

test('bytes that do not match the shared revision stay with the window that read them', async () => {
  const files = { one: 'old', two: 'old' }, reads = [], made = [], updates = [];
  const cache = new WindowAvatarCache(value => updates.push(value), async id => { reads.push(id); return new Blob([files[id]]); }, { createObjectURL(blob) { made.push(blob); return `blob:${made.length}`; }, revokeObjectURL() {} });
  const shown = async id => made[Number(updates.at(-1)[id].slice(5)) - 1].text();
  cache.sync(['one', 'two']); files.one = 'new';
  await Promise.all(['one', 'two'].map(id => cache.load(id, false, rev('old'))));
  assert.deepEqual(reads, ['one', 'two']); assert.equal(await shown('one'), 'new'); assert.equal(await shown('two'), 'old');
  cache.sync(['one', 'two']);
  await Promise.all([cache.load('one', false, rev('new')), cache.load('two', false, rev('old'))]);
  assert.deepEqual(reads, ['one', 'two', 'one']); assert.equal(await shown('one'), 'new'); assert.equal(await shown('two'), 'old'); cache.dispose();
});

test('PNG writes keep binary bytes and token authentication; errors retain server details', async t => {
  const previousWindow = globalThis.window, previousFetch = globalThis.fetch; const requests = [];
  globalThis.window = { mousecrew: { connection: async () => ({ baseUrl: 'http://127.0.0.1:4567', token: 'fixture-token' }) } };
  globalThis.fetch = async (url, options) => { requests.push({ url, options }); return { ok: true, status: 200, json: async () => ({ ok: true }), blob: async () => new Blob(['png']) }; };
  const client = localClient(globalThis.window.mousecrew), { api, readWindowAvatar } = client;
  t.after(() => { globalThis.window = previousWindow; globalThis.fetch = previousFetch; client.dispose(); });
  const png = new Blob(['test bytes'], { type: 'image/png' }); await api('/api/agents/one/avatar', { method: 'PUT', png }); await readWindowAvatar('one');
  assert.equal(requests[0].options.body, png); assert.equal(requests[0].options.headers['Content-Type'], 'image/png'); assert.ok(requests.every(r => r.options.headers.Authorization === 'Bearer fixture-token')); assert.ok(requests.every(r => !r.url.includes('fixture-token')));
  globalThis.fetch = async () => ({ ok: false, status: 400, json: async () => ({ error: 'agent roster is invalid', details: ['name conflict'] }) });
  await assert.rejects(api('/api/agents/one', { method: 'PATCH', body: { displayName: 'Taken' } }), e => e.message === 'agent roster is invalid' && e.details[0] === 'name conflict');
});

test('archiving the open window returns to Dashboard only after successful acknowledgement', async t => {
  let rejected = true, release;
  const archives = [];
  const h = await appHarness(t, { reply: async ({ id, route, options }) => {
    if (route !== '/api/agents/x/archive' || options.method !== 'POST') return;
    archives.push(id);
    if (rejected) return Response.json({ error: 'agent is busy' }, { status: 409 });
    await new Promise(resolve => { release = resolve; });
  } });
  const app = h.app('local'), row = () => document.querySelector('[data-sidebar-device="local"] .window-row[data-window="x"]');
  const surface = name => app.querySelector(`.${name}`) !== null;
  const menu = () => row().querySelector('[role="menu"]');
  await h.chooseWindow('local'); assert.equal(surface('conversation-surface'), true);
  assert.equal(menu().matches(':popover-open'), false, 'the row menu starts closed');
  await dispatch(row(), new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 20, button: 2 }));
  assert.equal(menu().matches(':popover-open'), true, 'right-click opens the row menu');
  await click(button(menu(), '归档'));
  const dialog = () => row()?.querySelector('dialog[aria-labelledby="archive-title"]') ?? null;
  await click(button(dialog(), '确认归档')); await h.settle();
  assert.deepEqual(archives, ['local']);
  assert.match(dialog().querySelector('[role="alert"]').textContent, /现在忙，等它空下来再归档/, 'the 409 reaches the row as a busy refusal');
  assert.equal(surface('conversation-surface'), true); assert.equal(surface('dashboard-surface'), false);
  rejected = false; await click(button(dialog(), '确认归档')); await h.settle();
  assert.deepEqual(archives, ['local', 'local']);
  assert.equal(surface('conversation-surface'), true, 'the open window stays while the archive is unacknowledged'); assert.equal(surface('dashboard-surface'), false);
  release(); await h.settle();
  assert.equal(surface('dashboard-surface'), true); assert.equal(row() === null, true);
});

function paintAvatar(t, png) {
  replaceGlobal(t, 'Image', class { decode() { return Promise.resolve(); } });
  replaceGlobal(t, 'createImageBitmap', async () => ({ width: 512, height: 512, close() {} }));
  t.mock.method(HTMLCanvasElement.prototype, 'getContext', () => ({ clearRect() {}, scale() {}, beginPath() {}, arc() {}, clip() {}, drawImage() {} }));
  t.mock.method(HTMLCanvasElement.prototype, 'toBlob', callback => callback(png));
}

async function sidebarIdentity(t) {
  const personal = { name: 'Personal identity', avatar: 'personal-avatar.png' }, sidebar = { name: 'Independent sidebar', avatar: 'sidebar-avatar.png' };
  const writes = { sidebarName: [], sidebarAvatar: [] }, unsynced = profile => ({ ok: true, value: { synced: false, profile } });
  const h = await appHarness(t, { bridge: {
    getProfile: async () => personal,
    getSidebarProfile: async () => unsynced(sidebar),
    setSidebarName: async name => { writes.sidebarName.push(name); return unsynced({ ...sidebar, name }); },
    setSidebarAvatar: async bytes => { writes.sidebarAvatar.push(bytes); return unsynced(sidebar); },
  } });
  const header = h.app('local').querySelector('aside.sidebar header.identity');
  assert.ok(header, 'actual App sidebar header exists');
  const profileWrites = () => h.bridgeCalls.filter(([name]) => /^(set|clear)Profile/.test(name));
  return { ...h, crew: { sidebarProfile: sidebar }, writes, header, profileWrites };
}

test('unsynced App sidebar displays its independent name and avatar, not my profile', async t => {
  const h = await sidebarIdentity(t);
  assert.equal(h.header.querySelector('h1').textContent, h.crew.sidebarProfile.name, 'sidebar header must show its independent name');
  assert.ok(button(h.header, `更换${h.crew.sidebarProfile.name}的头像`));
  assert.equal(h.header.querySelector('button.editable-avatar img').getAttribute('src'), h.crew.sidebarProfile.avatar, 'sidebar header must show its independent avatar');
  const html = h.header.innerHTML;
  assert.match(html, /Independent sidebar/); assert.match(html, /sidebar-avatar\.png/);
  assert.doesNotMatch(html, /Personal identity|personal-avatar\.png/);
});

test('unsynced App sidebar rename submits through EditableName only to the sidebar owner', async t => {
  const h = await sidebarIdentity(t);
  await click(button(h.header, '修改Independent sidebar的名字'));
  await type(h.header.querySelector('input'), 'New sidebar name');
  await submit(h.header.querySelector('form')); await h.settle();
  assert.deepEqual(h.writes.sidebarName, ['New sidebar name']);
  assert.deepEqual(h.profileWrites(), []);
});

test('unsynced App sidebar avatar submits through EditableAvatar only to the sidebar owner', async t => {
  paintAvatar(t, new Blob(['sidebar PNG'], { type: 'image/png' }));
  const h = await sidebarIdentity(t);
  await click(button(h.header, '更换Independent sidebar的头像')); await h.settle();
  const dialog = h.header.querySelector('dialog.avatar-dialog'); assert.ok(dialog, 'actual EditableAvatar opens its image editor');
  await click(button(dialog, '保存头像')); await h.settle();
  assert.deepEqual(h.writes.sidebarAvatar.map(bytes => Buffer.from(bytes).toString()), ['sidebar PNG']);
  assert.deepEqual(h.profileWrites(), []);
});
