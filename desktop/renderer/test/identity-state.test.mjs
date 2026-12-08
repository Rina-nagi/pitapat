import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { createHash } from 'node:crypto';
import { failOnConsoleErrors, idle } from './dom-harness.mjs';
import { crewHarness } from './crew-harness.mjs';
import { DEVICE_TERMINAL_OWNER, createTerminalStore } from '../src/terminalState.js';
import { avatarInitial } from './avatar-initial.mjs';

failOnConsoleErrors();
const deferred = () => Promise.withResolvers();
const json = (value, status = 200) => Response.json(value, { status });
const missing = () => new Response(null, { status: 404 });
const png = value => new Response(new Blob([value]), { headers: { 'Content-Type': 'image/png' } });
// The headers are in at once; the bytes only come with finish().
function heldBytes() {
  let controller;
  const response = new Response(new ReadableStream({ start(value) { controller = value; } }), { headers: { 'Content-Type': 'image/png' } });
  return { response, finish(value) { controller.enqueue(new TextEncoder().encode(value)); controller.close(); } };
}
// A thrown error with a status is the backend's answer; without one it is the network failing.
const answer = async write => { try { const value = await write(); return value instanceof Response ? value : json(value ?? { ok: true }); } catch (error) { if (error.status) return json({ error: error.message, code: error.code }, error.status); throw error; } };
const windowReads = { history: { messages: [] }, rounds: { rounds: [] }, todo: { sessionId: null, items: [] }, 'background-tasks': { sessionId: null, updatedAt: null, tasks: [] }, sessions: { sessions: [] } };

const urlLedgers = new WeakMap();
function objectUrls(t) {
  if (!urlLedgers.has(t)) {
    const created = [], revoked = [], create = URL.createObjectURL, revoke = URL.revokeObjectURL;
    t.mock.method(URL, 'createObjectURL', blob => { const url = create.call(URL, blob); created.push(url); return url; });
    t.mock.method(URL, 'revokeObjectURL', url => { revoked.push(url); revoke.call(URL, url); });
    urlLedgers.set(t, { created, revoked });
  }
  return urlLedgers.get(t);
}

// The real useCrew on the real device client; only the backend's answers are written here.
// `initialStatus` is the status list (a promise holds that read) and `poll(next)` swaps it before the 5-second poll;
// every window identity read waits for seat(); `avatarResponse(route)` answers a window avatar read;
// `mutate(action, id, value)` is the backend side of rename / avatar / archive; the profile routes answer through
// `profileResponse`, `profileAvatarResponse` and `profileWrite`. `mobile` is the phone, which has no desktop bridge.
async function harness(t, { active = null, initialStatus, workspaceRows = [], sideRows = [], groupRows = [], reply: own, avatarResponse, mutate = async () => {}, mobile = false, profileResponse, profileAvatarResponse, profileWrite, bridge } = {}) {
  let status = initialStatus || { example: { id: 'example', runner: 'pi', state: 'idle' } }, match;
  const seats = [], avatarRequests = [], profileRequests = [], profileAvatarRequests = [], profileWrites = [], { created, revoked } = objectUrls(t);
  const rows = data => Object.fromEntries(Object.entries(data).map(([id, agent]) => [id, { transport: 'local', ...agent }]));
  const reply = async ({ route, url, options }) => {
    const method = options.method || 'GET';
    const mine = await own?.({ route, url, options, method });
    if (mine) return mine;
    if (route === '/api/agents/status') return json(rows(await status));
    if (route === '/api/side-windows') return json({ sides: sideRows, workspaces: [] });
    if (route === '/api/workspaces' && method === 'GET') return json({ workspaces: workspaceRows });
    if (route === '/api/group/history') return json({ messages: groupRows });
    if (route === '/api/orders') return json([]);
    if (route === '/api/agents/seats') return json({ error: 'HTTP 404' }, 404);
    if (/^\/api\/agents\/[^/]+\/seat$/.test(route)) return new Promise(resolve => seats.push({ resolve, route }));
    if ((match = /^\/api\/agents\/([^/]+)\/avatar$/.exec(route))) {
      const id = decodeURIComponent(match[1]);
      if (method === 'PUT') return answer(() => mutate('avatar', id, options.body));
      avatarRequests.push({ url, options });
      return (await avatarResponse?.(route)) || missing();
    }
    if ((match = /^\/api\/agents\/([^/]+)$/.exec(route)) && method === 'PATCH') { const id = decodeURIComponent(match[1]); return answer(() => mutate('rename', id, JSON.parse(options.body).displayName)); }
    if ((match = /^\/api\/agents\/([^/]+)\/archive$/.exec(route)) && method === 'POST') { const id = decodeURIComponent(match[1]); return answer(() => mutate('archive', id)); }
    if (route === '/api/profile') { profileRequests.push({ url, options }); return profileResponse ? profileResponse() : json({ name: 'Pitapat', version: 'default', avatarRevision: null }); }
    if (route === '/api/profile/name' || (route === '/api/profile/avatar' && method === 'PUT')) { profileWrites.push({ url, options }); return profileWrite ? profileWrite(route, options) : json({ error: 'write not expected' }, 500); }
    if (route === '/api/profile/avatar') { profileAvatarRequests.push({ url, options }); return profileAvatarResponse ? profileAvatarResponse() : missing(); }
    if ((match = /^\/api\/agents?\/[^/]+\/([a-z-]+)$/.exec(route)) && Object.hasOwn(windowReads, match[1])) return json(structuredClone(windowReads[match[1]]));
  };
  const h = await crewHarness(t, { active, reply, bridge, mobile });
  return Object.assign(h, {
    agents: () => h.crew().agents,
    workspaces: () => h.crew().workspaces,
    avatars: () => h.crew().avatars,
    avatarRequests, profileRequests, profileAvatarRequests, profileWrites,
    created,
    revoked,
    retained: () => created.filter(url => resolveObjectURL(url)),
    // The desktop learns its device's state from the device list; the phone goes offline when the page goes to the background.
    serverState: state => mobile ? h.page(state === 'ready' ? 'visible' : 'hidden') : h.roster({ state }),
    async poll(next) { if (next !== undefined) status = next; return h.tick(5000); },
    async seat(value) { assert.ok(seats.length, 'an identity request is pending'); const { resolve } = seats.shift(); return h.run(() => resolve(json(value))); },
    pendingSeats: () => seats.map(seat => seat.route),
  });
}
const pi = { runner: 'pi', displayName: 'Example', pi: { model: 'old-pi-model' } };

const residence = { device: 'fixture-device-b', name: '乙台-7Q', mouse: 'example', kind: 'main', thread: null, collected: false };
test('residence follows the current status and is removed when the same id becomes a local terminal window', async t => {
  const h = await harness(t, { initialStatus: { example: { id: 'example', transport: 'terminal', residence } } });
  assert.equal(h.agents().example.residence.name, '乙台-7Q');
  await h.poll({ example: { id: 'example', transport: 'terminal' } });
  assert.equal(Object.hasOwn(h.agents().example, 'residence'), false);
  await h.seat({ id: 'example', displayName: '本机拉取窗', workspace: null });
  assert.equal(Object.hasOwn(h.agents().example, 'residence'), false, 'late seat does not restore residence');
});
test('residence name and side identity change with the current status; removal cannot be revived by a late seat', async t => {
  const h = await harness(t, { initialStatus: { example: { id: 'example', transport: 'terminal', residence } } });
  const changed = { ...residence, name: '换了台名', kind: 'side', thread: '新线', collected: true };
  await h.poll({ example: { id: 'example', transport: 'terminal', residence: changed } });
  assert.deepEqual(h.agents().example.residence, changed);
  await h.poll({}); assert.equal(h.agents().example, undefined);
  await h.seat({ id: 'example', displayName: '旧名', residence });
  assert.equal(h.agents().example, undefined);
});

test('agentsReady stays false until the first status response, even when transport is ready', async t => {
  const first = deferred(), h = await harness(t, { initialStatus: first.promise });
  assert.equal(h.crew().transport, 'ready'); assert.equal(h.crew().agentsReady, false);
  await h.run(() => first.resolve({ example: { id: 'example', state: 'idle' } }));
  assert.equal(h.crew().agentsReady, true); assert.ok(h.agents().example);
});

test('an authoritative empty status response marks the roster ready', async t => {
  const empty = deferred(), h = await harness(t, { initialStatus: empty.promise });
  assert.equal(h.crew().agentsReady, false);
  await h.run(() => empty.resolve({}));
  assert.equal(h.crew().agentsReady, true); assert.deepEqual(Object.keys(h.agents()), []);
});

test('connection loss clears agentsReady until a current status response arrives', async t => {
  const h = await harness(t); assert.equal(h.crew().agentsReady, true);
  await h.serverState('offline'); assert.equal(h.crew().agentsReady, false);
  const fresh = deferred(); await h.poll(fresh.promise); await h.serverState('ready');
  assert.equal(h.crew().agentsReady, false); await h.run(() => fresh.resolve({})); assert.equal(h.crew().agentsReady, true);
});

test('a late pre-reconnect status cannot mark a newer pending roster ready', async t => {
  const old = deferred(), fresh = deferred(), h = await harness(t, { initialStatus: old.promise });
  await h.serverState('offline'); await h.poll(fresh.promise); await h.serverState('ready');
  await h.run(() => old.resolve({ stale: { id: 'stale', state: 'idle' } }));
  assert.equal(h.crew().agentsReady, false); assert.deepEqual(Object.keys(h.agents()), []);
  await h.run(() => fresh.resolve({})); assert.equal(h.crew().agentsReady, true); assert.deepEqual(Object.keys(h.agents()), []);
});

for (const [label, workDir, workDirOverride] of [['inherited', '/tmp/desk', ''], ['overridden', '/tmp/normalized', '~/custom'], ['missing', '', '']]) {
  test(`seat keeps effective and override directories separate: ${label}`, async t => {
    const h = await harness(t, { initialStatus: { example: { id: 'example', transport: 'local', state: 'idle' } } });
    await h.seat({ ...pi, workspace: 'desk', workDir, workDirOverride });
    const agent = h.agents().example, calls = [];
    const bridge = { openTerminal: async args => { calls.push(args); return { id: 'fixture' }; }, closeTerminal: async () => {} };
    assert.equal(agent.workDir, workDir); assert.equal(agent.workDirOverride, workDirOverride);
    const store = createTerminalStore(bridge); t.after(() => store.dispose());
    store.show(DEVICE_TERMINAL_OWNER, undefined, 'Device');
    await store.attach(store.windows.get(DEVICE_TERMINAL_OWNER).selected, { write() {}, enable() {}, disable() {} }, 80, 24);
    assert.equal(calls.length, 1); assert.equal(calls[0].cwd, undefined); assert.equal(calls[0].scope, 'device');
  });
}

test('a successful Claude identity clears the previous Pi model on the same window', async t => {
  const h = await harness(t); await h.seat(pi);
  assert.equal(h.agents().example.model, 'old-pi-model');
  await h.poll({ example: { id: 'example', runner: 'claude', state: 'idle' } });
  await h.seat({ runner: 'claude', displayName: 'Example' });
  assert.equal(h.agents().example.runner, 'claude');
  assert.equal(h.agents().example.model, null);
});

test('workspace groups and authenticated avatar blobs come from their authoritative endpoints', async t => {
  const h = await harness(t, {
    initialStatus: {
      one: { id: 'one', runner: 'pi', state: 'idle' },
      two: { id: 'two', runner: 'claude', state: 'idle' },
    },
    workspaceRows: [{ id: 'desk', displayName: 'Desk', windows: ['one', 'two'] }],
    avatarResponse: route => route.endsWith('/one/avatar') ? png('png') : missing(),
  });

  assert.deepEqual(h.workspaces(), [{ id: 'desk', displayName: 'Desk', windows: ['one', 'two'] }]);
  assert.equal(h.avatars().one, h.created[0]);
  assert.equal(avatarInitial(h.avatars().two), 'o');
  assert.equal(h.avatarRequests.length, 2);
  assert.ok(h.avatarRequests.every(request => request.options.headers.Authorization === 'Bearer fixture-local'));
  await h.unmount();
  assert.deepEqual(h.revoked, h.created);
  assert.deepEqual(h.retained(), []);
});

test('an avatar body finishing after effect cleanup never creates an object URL', async t => {
  const body = heldBytes();
  const h = await harness(t, { avatarResponse: () => body.response });
  assert.equal(h.avatarRequests.length, 1);

  await h.unmount();
  await h.run(() => { body.finish('late avatar'); return idle(); });

  assert.deepEqual(h.created, []);
  assert.deepEqual(h.retained(), []);
});

test('a stale avatar body creates no URL while the fresh retry is owned until cleanup', async t => {
  const oldBody = heldBytes(), freshBody = heldBytes();
  const bodies = [oldBody, freshBody];
  const h = await harness(t, { avatarResponse: () => bodies.shift().response });
  assert.equal(h.avatarRequests.length, 1);

  await h.serverState('connecting');
  await h.run(() => { oldBody.finish('stale avatar'); return idle(); });
  assert.deepEqual(h.created, []);
  await h.serverState('ready');
  assert.equal(h.avatarRequests.length, 2);
  assert.deepEqual(h.created, []);

  await h.run(() => { freshBody.finish('fresh avatar'); return idle(); });
  assert.equal(h.created.length, 1);
  assert.equal(h.avatars().example, h.created[0]);
  assert.equal(await resolveObjectURL(h.created[0]).text(), 'fresh avatar');
  assert.deepEqual(h.retained(), h.created);

  await h.unmount();
  assert.deepEqual(h.revoked, h.created);
  assert.deepEqual(h.retained(), []);
});

test('a successful identity with a missing model clears it even without a runner change', async t => {
  const h = await harness(t); await h.seat(pi);
  await h.poll(); await h.seat({ runner: 'pi', displayName: 'Example', pi: {} });
  assert.equal(h.agents().example.model, null);
});

test('status polling preserves identity until a successful fresh seat replaces it', async t => {
  const h = await harness(t); await h.seat(pi);
  await h.poll({ example: { id: 'example', runner: 'pi', state: 'busy' } });
  assert.equal(h.agents().example.displayName, 'Example');
  assert.equal(h.agents().example.model, 'old-pi-model');
  assert.equal(h.agents().example.state, 'busy');
  await h.seat({ runner: 'pi', displayName: 'Renamed', pi: { model: 'new-pi-model' } });
  assert.equal(h.agents().example.displayName, 'Renamed');
  assert.equal(h.agents().example.model, 'new-pi-model');
});

test('status polling re-reads only the open window and windows whose brain changed', async t => {
  const idle = id => ({ id, runner: 'pi', state: 'idle' });
  const h = await harness(t, { active: 'b', initialStatus: { a: idle('a'), b: idle('b'), c: idle('c') } });
  const drain = async () => { while (h.pendingSeats().length) await h.seat(pi); };
  await drain();
  await h.poll();
  assert.deepEqual(h.pendingSeats(), ['/api/agents/b/seat']);
  await drain();
  await h.poll({ a: idle('a'), b: idle('b'), c: { ...idle('c'), lastBrainSwitch: { at: '2026-01-01T00:00:00.000Z' } } });
  assert.deepEqual(h.pendingSeats().sort(), ['/api/agents/b/seat', '/api/agents/c/seat']);
  await drain();
  await h.call(crew => crew.saveName('a', 'Renamed'));
  assert.deepEqual(h.pendingSeats().sort(), ['/api/agents/a/seat', '/api/agents/b/seat', '/api/agents/c/seat']);
});

test('a seat reply that lands after its window was removed does not mark the returning window as read', async t => {
  const h = await harness(t);
  await h.poll({});
  while (h.pendingSeats().length) await h.seat(pi);
  assert.equal(h.agents().example, undefined);
  await h.poll({ example: { id: 'example', runner: 'pi', state: 'idle' } });
  assert.deepEqual(h.pendingSeats(), ['/api/agents/example/seat']);
  await h.seat({ ...pi, displayName: 'Back' });
  assert.equal(h.agents().example.displayName, 'Back');
  assert.equal(h.agents().example.launchReady, true);
});

test('a late identity read cannot resurrect a window removed by a newer status list', async t => {
  const h = await harness(t); await h.seat(pi);
  await h.poll(); await h.poll({});
  assert.equal(h.agents().example, undefined);
  await h.seat(pi);
  assert.equal(h.agents().example, undefined);
});

test('rename refreshes shared identity, keeps failed rename intact and preserves group sender IDs', async t => {
  let rejected = false;
  const h = await harness(t, { groupRows: [{ ts: '2026-01-01', role: 'assistant', content: 'Hello', metadata: { sender: 'example', displayName: 'Old' } }], mutate: async action => { if (action === 'rename' && rejected) throw Object.assign(new Error('displayName conflict'), { status: 409 }); } });
  await h.seat(pi);
  assert.equal(h.crew().group[0].windowId, 'example');
  await h.call(crew => crew.saveName('example', 'New'));
  await h.seat(pi); // The pre-rename read finishes late and must be discarded.
  await h.seat({ ...pi, displayName: 'New' });
  assert.equal(h.agents().example.displayName, 'New');
  assert.deepEqual(h.crew().group.map(({ text, windowId }) => [text, windowId]), [['Hello', 'example']], 'the same group message keeps its sender ID once the rename has landed');
  rejected = true; await assert.rejects(h.call(crew => crew.saveName('example', 'Forbidden')), /displayName conflict/);
  assert.equal(h.agents().example.displayName, 'New');
});

test('avatar cache is shared across view changes, refetches after save and releases on archive', async t => {
  const status = { example: { id: 'example', runner: 'pi', state: 'idle' } };
  const h = await harness(t, { initialStatus: status, avatarResponse: () => png('png'), mutate: async action => { if (action === 'archive') { delete status.example; return { path: '/workspace/.mousecrew/archive/example' }; } return {}; } });
  await h.seat(pi);
  const first = h.avatars().example; assert.equal(h.avatarRequests.length, 1);
  await h.activate('example'); await h.poll(); await h.activate(null); await h.poll();
  assert.equal(h.avatars().example, first); assert.equal(h.avatarRequests.length, 1);
  await h.call(crew => crew.saveAvatar('example', new Blob(['new png'])));
  assert.equal(h.avatarRequests.length, 2); assert.notEqual(h.avatars().example, first); assert.ok(h.revoked.includes(first));
  await h.call(crew => crew.archive('example'));
  assert.equal(h.agents().example, undefined); assert.equal(h.avatars().example, undefined); assert.equal(h.retained().length, 0);
  assert.match(h.crew().notice, /已归档：\/workspace/);
});

test('archive conflict preserves the window and its avatar', async t => {
  const h = await harness(t, { avatarResponse: () => png('png'), mutate: async () => { throw Object.assign(new Error('agent is busy'), { status: 409 }); } });
  await h.seat(pi); const avatar = h.avatars().example;
  assert.ok(avatar.startsWith('blob:'));
  await assert.rejects(h.call(crew => crew.archive('example')), error => error.status === 409);
  assert.equal(h.agents().example.displayName, pi.displayName); assert.equal(h.avatars().example, avatar);
});

test('a late avatar cannot recreate an archived window URL', async t => {
  let body = heldBytes();
  const status = { example: { id: 'example', runner: 'pi', state: 'idle' } };
  const h = await harness(t, { initialStatus: status, avatarResponse: () => body.response, mutate: async action => action === 'archive' ? { path: '/workspace/.mousecrew/archive/example' } : {} });
  assert.equal(h.avatarRequests.length, 1);
  await h.poll({}); await h.run(() => { body.finish('late'); return idle(); });
  assert.equal(h.created.length, 0); assert.equal(h.avatars().example, undefined);
  body = heldBytes(); await h.poll(status);
  assert.equal(h.avatarRequests.length, 2, 'the returning window reads its avatar again');
  // The status list after the archive is held, so only the archive itself can let go of the avatar read.
  const list = deferred(); await h.poll(list.promise);
  await h.call(crew => crew.archive('example'));
  assert.equal(h.agents().example, undefined, 'the archive succeeded before the bytes arrive');
  await h.run(() => { body.finish('late after archive'); return idle(); });
  assert.equal(h.created.length, 0); assert.equal(h.avatars().example, undefined);
  await h.run(() => list.resolve({}));
  assert.equal(h.created.length, 0); assert.equal(h.retained().length, 0);
});

const profileReply = data => json(data);
const avatarReply = value => png(value);

test('without a desktop bridge the shared profile comes from the authenticated profile API and follows revisions', async t => {
  let data = { name: 'First person', version: 'v1', avatarRevision: 'a1' };
  const h = await harness(t, { mobile: true, profileResponse: () => profileReply(data), profileAvatarResponse: () => avatarReply(data.avatarRevision) });
  assert.equal(h.crew().profile.name, 'First person'); const first = h.crew().profile.avatar;
  assert.ok(first); assert.equal(await resolveObjectURL(first).text(), 'a1');
  assert.ok(h.profileRequests.length > 0); assert.equal(h.profileAvatarRequests.length, 1);
  for (const call of [...h.profileRequests, ...h.profileAvatarRequests]) {
    assert.equal(call.options.headers.Authorization, 'Bearer fixture-home'); assert.equal(call.options.cache, 'no-store');
  }
  await h.poll(); await h.poll(); assert.equal(h.profileAvatarRequests.length, 1); assert.equal(h.crew().profile.avatar, first);
  data = { ...data, name: 'Renamed person', version: 'v2' }; await h.poll();
  assert.equal(h.crew().profile.name, 'Renamed person'); assert.equal(h.profileAvatarRequests.length, 1);
  const reads = h.profileRequests.length;
  await h.activate('example'); await h.poll(); await h.activate(null); await h.poll();
  assert.equal(h.profileRequests.length, reads + 2); assert.equal(h.crew().profile.avatar, first); assert.equal(h.profileAvatarRequests.length, 1);
  data = { name: 'Second person', version: 'v3', avatarRevision: 'a2' }; await h.poll();
  assert.equal(h.crew().profile.name, 'Second person'); assert.equal(h.profileAvatarRequests.length, 2);
  assert.notEqual(h.crew().profile.avatar, first); assert.equal(await resolveObjectURL(h.crew().profile.avatar).text(), 'a2'); assert.ok(h.revoked.includes(first));
  data = { ...data, version: 'v4', avatarRevision: null }; await h.poll();
  assert.equal(h.crew().profile.avatar, null); assert.equal(h.profileAvatarRequests.length, 2); assert.equal(h.retained().length, 0);
});

test('profile failures preserve the displayed identity and retry without committing the failed avatar revision', async t => {
  let data = { name: 'Known', version: 'v1', avatarRevision: 'a1' }, failProfile = false, failAvatar = false;
  const h = await harness(t, { mobile: true,
    profileResponse: () => { if (failProfile) throw Error('profile offline'); return profileReply(data); },
    profileAvatarResponse: () => { if (failAvatar) throw Error('avatar offline'); return avatarReply(data.avatarRevision); },
  }); const before = h.crew().profile;
  failProfile = true; await h.poll(); assert.equal(h.crew().profile, before);
  failProfile = false; failAvatar = true; data = { name: 'Changed', version: 'v2', avatarRevision: 'a2' };
  await h.poll(); assert.equal(h.crew().profile, before); assert.equal(h.profileAvatarRequests.length, 2);
  failAvatar = false; await h.poll(); assert.equal(h.profileAvatarRequests.length, 3); assert.equal(h.crew().profile.name, 'Changed');
  assert.equal(await resolveObjectURL(h.crew().profile.avatar).text(), 'a2');
});

test('default and removed profile avatars use null, including a 404 between metadata and bytes', async t => {
  let data = { name: 'Pitapat', version: 'v0', avatarRevision: null };
  const first = deferred();
  const h = await harness(t, { mobile: true, profileResponse: async () => { await first.promise; return profileReply(data); } });
  assert.equal(h.crew().profile.name, '', 'no name is guessed while the read is pending');
  await h.run(() => first.resolve());
  assert.equal(h.crew().profile.name, 'Pitapat'); assert.equal(h.crew().profile.avatar, null); assert.equal(h.profileAvatarRequests.length, 0);
  data = { name: 'No picture', version: 'v1', avatarRevision: 'gone-before-read' }; await h.poll(); await h.poll();
  assert.equal(h.crew().profile.avatar, null); assert.equal(h.profileAvatarRequests.length, 1);
});

test('late profile bytes after disconnect or unmount never replace the current profile or leak a URL', async t => {
  const late = deferred(); let data = { name: 'Old', version: 'v1', avatarRevision: 'a1' }, waiting = false, body = late;
  const h = await harness(t, { mobile: true, profileResponse: () => profileReply(data), profileAvatarResponse: () => waiting ? body.promise : avatarReply(data.avatarRevision) });
  const first = h.crew().profile.avatar;
  waiting = true; data = { name: 'Late', version: 'v2', avatarRevision: 'a2' }; await h.poll();
  assert.equal(h.profileAvatarRequests.length, 2);
  await h.serverState('offline'); waiting = false; data = { name: 'Current', version: 'v3', avatarRevision: 'a3' }; await h.serverState('ready');
  assert.equal(h.crew().profile.name, 'Current'); const current = h.crew().profile.avatar, made = h.created.length;
  assert.deepEqual(h.retained(), [current], 'after the reconnect only the current profile URL is alive');
  await h.run(() => late.resolve(avatarReply('stale'))); assert.equal(h.crew().profile.avatar, current); assert.ok(h.revoked.includes(first));
  assert.equal(h.created.length, made, 'the stale bytes build no URL'); assert.deepEqual(h.retained(), [current]);
  const last = deferred(); waiting = true; body = last; data = { name: 'After close', version: 'v4', avatarRevision: 'a4' }; await h.poll();
  assert.equal(h.profileAvatarRequests.length, 4);
  const count = h.created.length; await h.unmount(); await h.run(() => last.resolve(avatarReply('closed')));
  assert.equal(h.created.length, count); assert.equal(h.retained().length, 0);
});

test('mounted device crews re-read shared profiles on changes without polling or remounting; failed writes do not notify', async t => {
  let person = { name: 'Person', avatar: null }, sidebar = null, synced = true, reads = 0;
  const listeners = new Set(), changes = [];
  const readSidebar = () => ({ ok: true, value: { profile: { ...(synced ? person : sidebar) }, synced, error: null } });
  const publish = () => { changes.push('changed'); for (const listener of listeners) listener(); };
  const bridge = {
    getProfile: async () => { reads++; return { ...person }; }, getSidebarProfile: async () => readSidebar(),
    onProfileChanged(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async setProfileName(name) { person = { ...person, name }; publish(); return { ...person }; },
    async setProfileSync(value) { if (!value) sidebar = { ...person }; synced = value; publish(); return readSidebar(); },
    async setSidebarName(name) { if (!name) return { ok: false, error: { code: 'write_failed', message: 'not saved' } }; if (synced) person = { ...person, name }; else sidebar = { ...sidebar, name }; publish(); return readSidebar(); },
    async setSidebarAvatar(bytes) { const avatar = 'data:' + bytes.length; if (synced) person = { ...person, avatar }; else sidebar = { ...sidebar, avatar }; publish(); return readSidebar(); },
  };
  const a = await harness(t, { bridge }), b = await harness(t, { bridge });
  t.after(() => { assert.equal(listeners.size, 0); });
  assert.equal(listeners.size, 2); assert.equal(a.crew().profileSynced, true); assert.equal(b.crew().sidebarProfile.name, 'Person');
  await a.call(crew => crew.saveProfileName('Canonical'));
  assert.equal(b.crew().profile.name, 'Canonical'); assert.equal(b.crew().sidebarProfile.name, 'Canonical');
  await a.call(crew => crew.setProfileSync(false)); assert.equal(b.crew().profileSynced, false);
  await a.call(crew => crew.saveSidebarName('Independent'));
  assert.equal(b.crew().sidebarProfile.name, 'Independent'); assert.equal(b.crew().profile.name, 'Canonical');
  await b.call(crew => crew.saveSidebarAvatar(new Blob(['png'])));
  assert.equal(a.crew().sidebarProfile.avatar, 'data:3'); assert.equal(a.crew().profile.avatar, null);
  await a.call(crew => crew.saveProfileName('User only'));
  assert.equal(b.crew().profile.name, 'User only'); assert.equal(b.crew().sidebarProfile.name, 'Independent');
  const before = reads, notified = changes.length;
  await assert.rejects(a.call(crew => crew.saveSidebarName('')), /not saved/);
  assert.equal(changes.length, notified); assert.equal(reads, before); assert.equal(b.crew().sidebarProfile.name, 'Independent');
  await b.call(crew => crew.setProfileSync(true));
  assert.equal(a.crew().profileSynced, true); assert.equal(a.crew().sidebarProfile.name, 'User only');
});

test('有桥时轮询比 HTTP 那份的 version：一样不重读，变了照桥重读一次', async t => {
  // 手机直接写后台时桥不会推 profile:changed；桌面在状态轮询里比 version 自己发现。
  let version = 'v1', bridgeReads = 0, person = { name: 'Person', version: 'v1', avatar: null };
  const h = await harness(t, {
    profileResponse: () => profileReply({ name: person.name, version, avatarRevision: null }),
    bridge: {
      getProfile: async () => { bridgeReads++; return { name: person.name, version: person.version, avatar: person.avatar }; },
    },
  });
  assert.equal(h.crew().profile.name, 'Person');
  const opened = bridgeReads;
  await h.poll(); assert.equal(bridgeReads, opened, 'HTTP 的 version 和桥上一份一样，不重读');
  const firstRound = h.profileRequests.length;
  assert.ok(firstRound > 0, '本机这台的轮询会比 HTTP 那份的 version');
  person = { ...person, name: 'Renamed', version: 'v2' }; version = 'v2';
  await h.poll();
  assert.equal(bridgeReads, opened + 1, 'version 变了只重读一次');
  assert.equal(h.crew().profile.name, 'Renamed');
  await h.poll();
  assert.equal(bridgeReads, opened + 1, '跟上以后不再重读');
  assert.ok(h.profileAvatarRequests.length === 0, '有桥不读 HTTP 头像字节');
});

test('没桥时 saveProfileName / saveProfileAvatar 发到两个写口，保存完这一端当场是新值', async t => {
  let person = { name: 'First', version: 'v1', avatarRevision: null };
  const h = await harness(t, {
    mobile: true,
    profileResponse: () => profileReply(person),
    profileWrite: (route, options) => {
      if (route === '/api/profile/name') person = { ...person, name: JSON.parse(options.body).name, version: 'v2' };
      else person = { ...person, version: 'v3', avatarRevision: 'rev-after' };
      return json({ ...person });
    },
  });
  assert.equal(h.crew().profile.name, 'First');
  await h.call(crew => crew.saveProfileName('Renamed'));
  assert.equal(h.crew().profile.name, 'Renamed', '名字保存完当场是新值，不等轮询');
  const beforeAvatar = h.profileAvatarRequests.length;
  await h.call(crew => crew.saveProfileAvatar(new Blob(['png-bytes'])));
  assert.equal(h.crew().profile.avatarRevision, 'rev-after');
  assert.ok(h.crew().profile.avatar, '头像保存完当场有图');
  assert.equal(await resolveObjectURL(h.crew().profile.avatar).text(), 'png-bytes', '用的是刚传上去的那份字节');
  assert.equal(h.profileAvatarRequests.length, beforeAvatar, '保存成功不再回头读一遍字节');
  assert.equal(h.profileWrites.length, 2);
  assert.equal(h.profileWrites[0].url.pathname, '/api/profile/name');
  assert.equal(h.profileWrites[0].options.method, 'PUT');
  assert.deepEqual(JSON.parse(h.profileWrites[0].options.body), { name: 'Renamed' });
  assert.equal(h.profileWrites[1].url.pathname, '/api/profile/avatar');
  assert.equal(h.profileWrites[1].options.method, 'PUT');
  assert.equal(new TextDecoder().decode(h.profileWrites[1].options.body), 'png-bytes');
  assert.equal(h.profileWrites[1].options.headers['Content-Type'], 'image/png');
  for (const write of h.profileWrites) assert.equal(write.options.headers.Authorization, 'Bearer fixture-home');
});

test('没桥时改名前先发的旧轮询晚回，盖不回保存成功的名字', async t => {
  let person = { name: 'First', version: 'v1', avatarRevision: null }, held = null;
  const h = await harness(t, {
    mobile: true,
    profileResponse: () => {
      if (!held) return profileReply(person);
      const snapshot = structuredClone(person); // HTTP 响应在发送那一刻定格，不随后来的写变
      return held.promise.then(() => profileReply(snapshot));
    },
    profileWrite: (route, options) => {
      person = { ...person, name: JSON.parse(options.body).name, version: 'v2' };
      return json({ ...person });
    },
  });
  assert.equal(h.crew().profile.name, 'First');
  // 发一轮轮询：它读到的快照是改名前的旧名字、回得慢；还没回的时候改名成功
  held = deferred();
  const beforeRound = h.profileRequests.length;
  await h.poll();
  assert.equal(h.profileRequests.length, beforeRound + 1, '轮询这轮确实发出去了');
  await h.call(crew => crew.saveProfileName('Renamed'));
  assert.equal(h.crew().profile.name, 'Renamed', '保存完当场是新值');
  // 旧轮询这才回（快照是改名前的旧名字），不许盖回去
  await h.run(() => held.resolve());
  assert.equal(h.crew().profile.name, 'Renamed', '晚回的旧读取盖不回保存成功的名字');
});

test('没桥时保存头像期间再改名，两笔按调用序落，头像名字都是新值', async t => {
  let person = { name: 'First', version: 'v1', avatarRevision: null };
  const avatarSlow = deferred();
  const order = [];
  const h = await harness(t, {
    mobile: true,
    profileResponse: () => profileReply(person),
    profileWrite: (route, options) => {
      if (route === '/api/profile/avatar') {
        order.push('avatar');
        person = { ...person, version: 'v3', avatarRevision: 'rev-after' };
        const body = { ...person };
        return avatarSlow.promise.then(() => json(body));
      }
      order.push('name');
      person = { ...person, name: JSON.parse(options.body).name, version: 'v2' };
      return json({ ...person });
    },
  });
  assert.equal(h.crew().profile.name, 'First');
  // 头像这笔先发到后台、回包扣着，这时再调改名：写串成一条队，谁先调谁先发
  let saving, renaming, avatarSettled = false;
  const settle = () => { avatarSettled = true; };
  await h.call(crew => {
    saving = crew.saveProfileAvatar(new Blob(['png-bytes']));
    saving.then(settle, settle);
    return idle();
  });
  assert.deepEqual(order, ['avatar'], '头像 PUT 已经到了后台');
  assert.equal(avatarSettled, false, '头像回包还扣着');
  await h.call(crew => {
    renaming = crew.saveProfileName('Renamed');
    return idle();
  });
  assert.equal(avatarSettled, false, '改名时头像回包仍扣着');
  assert.deepEqual(order, ['avatar'], '头像回包还在等，改名不抢发');
  await h.run(async () => { avatarSlow.resolve(); await saving; await renaming; });
  assert.deepEqual(order, ['avatar', 'name'], '两笔按调用序发到后台');
  assert.ok(h.crew().profile.avatar, '头像这笔后到也应用上');
  assert.equal(await resolveObjectURL(h.crew().profile.avatar).text(), 'png-bytes');
  assert.equal(h.crew().profile.avatarRevision, 'rev-after');
  assert.equal(h.crew().profile.name, 'Renamed', '名字是后一笔写下去的新值');
});

test('没桥时改名，对账读头像失败一次：名字保住、旧图不掉，网络好了轮询重取新图', async t => {
  // B-003 回归：别的端换了头像后手机改名成功，新图只读失败一次——失败不能当空图、
  // revision 不能记成已读，否则这张图在这个会话里一直消失。
  let person = { name: 'First', version: 'v1', avatarRevision: null };
  let failAvatar = false;
  const h = await harness(t, {
    mobile: true,
    profileResponse: () => profileReply(person),
    profileAvatarResponse: () => { if (failAvatar) throw Error('avatar offline'); return avatarReply(person.avatarRevision); },
    profileWrite: (route, options) => {
      person = { ...person, name: JSON.parse(options.body).name, version: 'v3' };
      return json({ ...person });
    },
  });
  assert.equal(h.crew().profile.name, 'First');
  // 别的端（或这台之前的状态）换上了头像 a1：改名写口回包带着新的 avatarRevision
  person = { ...person, avatarRevision: 'a1', version: 'v2' };
  failAvatar = true; // 网络抖一下：对账读字节失败这一次
  await h.call(crew => crew.saveProfileName('Renamed'));
  assert.equal(h.crew().profile.name, 'Renamed', '改名这笔保持成功');
  assert.equal(h.crew().profile.avatar, null, '从没读到过图就还是没有，不出现旧图配新号之外的坏态');
  // 网络恢复：轮询比出 revision 没记成已读，会重新取图
  failAvatar = false;
  await h.poll(); await h.poll();
  assert.equal(await resolveObjectURL(h.crew().profile.avatar).text(), 'a1', '恢复后轮询把新图取回来');
  // 再来一遍、这回手上本来有旧图：读失败时旧图不掉
  person = { ...person, avatarRevision: 'a2', version: 'v4' };
  const oldAvatar = h.crew().profile.avatar;
  failAvatar = true;
  await h.call(crew => crew.saveProfileName('RenamedAgain'));
  assert.equal(h.crew().profile.avatar, oldAvatar, '对账读失败时手上旧图不丢');
  assert.equal(h.crew().profile.name, 'RenamedAgain');
  failAvatar = false;
  await h.poll(); await h.poll();
  assert.equal(await resolveObjectURL(h.crew().profile.avatar).text(), 'a2', '恢复后换成新图');
});

test('status avatar revisions update and clear the shared window cache, while missing revisions keep one read', async t => {
  const status = revision => ({ example: { id: 'example', state: 'idle', avatarRevision: revision }, legacy: { id: 'legacy', state: 'idle' } });
  let bytes = 'one'; const h = await harness(t, { initialStatus: status('r1'), avatarResponse: () => avatarReply(bytes) });
  const first = h.avatars().example; assert.equal(h.avatarRequests.length, 2);
  await h.poll(status('r1')); await h.poll(status('r1')); assert.equal(h.avatarRequests.length, 2);
  bytes = 'two'; await h.poll(status('r2')); assert.equal(h.avatarRequests.length, 3); assert.notEqual(h.avatars().example, first);
  assert.equal(await resolveObjectURL(h.avatars().example).text(), 'two');
  await h.poll(status(null)); assert.equal(h.avatars().example, undefined); assert.equal(h.avatarRequests.length, 3);
});

test('同一张头像的几扇窗只取一次，各自拿到自己的地址', async t => {
  const revision = createHash('sha256').update('shared').digest('hex');
  const status = Object.fromEntries(['one', 'two', 'three'].map(id => [id, { id, state: 'idle', avatarRevision: revision }]));
  const h = await harness(t, { initialStatus: status, avatarResponse: () => avatarReply('shared') });
  for (let i = 0; i < 20 && ['one', 'two', 'three'].some(id => !h.avatars()[id]); i++) await h.run(idle);
  assert.deepEqual(['one', 'two', 'three'].filter(id => !h.avatars()[id]), [], 'all three windows have an address within 20 turns');
  assert.equal(h.avatarRequests.length, 1);
  const urls = ['one', 'two', 'three'].map(id => h.avatars()[id]);
  assert.equal(new Set(urls).size, 3);
  for (const url of urls) assert.equal(await resolveObjectURL(url).text(), 'shared');
});

test('同区主副窗没有头像时用主窗默认图，上传刷新全部窗口且另一工作区不变', async t => {
  let uploaded = false;
  const status = { codex: { id: 'codex', transport: 'local', avatarRevision: null }, side: { id: 'side', transport: 'local', avatarRevision: null }, architect: { id: 'architect', transport: 'local', avatarRevision: null } };
  const workspaces = [{ id: 'desk', windows: ['side', 'codex'], mouseName: '主鼠' }, { id: 'other', windows: ['architect'] }];
  const h = await harness(t, { initialStatus: status, workspaceRows: workspaces, sideRows: [{ id: 'side', side: { parentThread: '设置入口' } }], avatarResponse: route => uploaded && !route.includes('/architect/') ? avatarReply('shared-image') : missing(), mutate: async (action, id) => { assert.equal(action, 'avatar'); assert.equal(id, 'side'); uploaded = true; status.codex.avatarRevision = status.side.avatarRevision = 'new'; } });
  assert.equal(avatarInitial(h.avatars().codex), 'c'); assert.equal(h.avatars().side, h.avatars().codex);
  const other = h.avatars().architect; assert.equal(avatarInitial(other), 'a');
  await h.call(crew => crew.saveWorkspaceAvatar('desk', new Blob(['png'])));
  for (const id of ['codex', 'side']) assert.equal(await resolveObjectURL(h.avatars()[id]).text(), 'shared-image');
  assert.equal(h.avatars().architect, other);
});

test('混合工作区不读非local头像，上传只刷新local且非local不跟着换', async t => {
  const status = Object.fromEntries([['remote', 'remote'], ['terminal', 'terminal'], ['codex', 'local'], ['side', 'local']].map(([id, transport]) => [id, { id, transport, avatarRevision: null }]));
  const h = await harness(t, { initialStatus: status, workspaceRows: [{ id: 'desk', windows: Object.keys(status) }], avatarResponse: route => /\/(remote|terminal)\//.test(route) ? json({ error: 'window_not_local' }, 409) : avatarReply('shared-local'), mutate: async (action, id) => { assert.equal(action, 'avatar'); assert.equal(id, 'codex'); status.codex.avatarRevision = status.side.avatarRevision = 'new'; } });
  const before = { remote: h.avatars().remote, terminal: h.avatars().terminal };
  await h.call(crew => crew.saveWorkspaceAvatar('desk', new Blob(['png'])));
  assert.ok(h.avatarRequests.length >= 2);
  assert.ok(h.avatarRequests.every(({ url }) => !/\/(remote|terminal)\//.test(url.pathname)));
  for (const id of ['codex', 'side']) assert.equal(await resolveObjectURL(h.avatars()[id]).text(), 'shared-local');
  for (const id of ['remote', 'terminal']) assert.equal(h.avatars()[id], before[id]);
  assert.equal(h.crew().notice, '');
});

test('全非local工作区不发头像读取或写入', async t => {
  const h = await harness(t, { initialStatus: { remote: { id: 'remote', transport: 'remote' } }, workspaceRows: [{ id: 'desk', windows: ['remote'] }], mutate() { assert.fail('must not write'); } });
  await assert.rejects(h.call(crew => crew.saveWorkspaceAvatar('desk', new Blob(['png']))), /没有可修改头像的本地窗口/);
  assert.equal(h.avatarRequests.length, 0);
  assert.deepEqual(h.requests.filter(request => request.route.endsWith('/avatar')).map(request => `${request.options.method || 'GET'} ${request.route}`), []);
});

test('工作区动作按真实口子提交，归档拒绝不删数据，成功移除并可恢复', async t => {
  const status = { codex: { id: 'codex', transport: 'local' }, side: { id: 'side', transport: 'local' } };
  const original = { id: 'desk / one', displayName: '旧工作区', mouseName: '主鼠', windows: ['codex', 'side'] };
  const rows = [original], sides = [{ id: 'side' }], calls = []; let rejectArchive = true;
  const h = await harness(t, { initialStatus: status, workspaceRows: rows, sideRows: sides, reply: ({ route, options, method }) => {
    if (route === '/api/workspaces/desk%20%2F%20one' && method === 'PATCH') { calls.push([route, options]); rows[0] = { ...rows[0], ...JSON.parse(options.body) }; return json({ workspace: rows[0] }); }
    if (route === '/api/workspaces/desk%20%2F%20one/archive' && method === 'POST') { calls.push([route, options]); if (rejectArchive) return json({ error: 'busy', code: 'workspace_busy' }, 409); rows.length = 0; sides.length = 0; delete status.codex; delete status.side; return json({ archive: { id: 'saved' } }); }
    if (route === '/api/workspace-archives') return json({ archives: [{ id: 'saved' }] });
    if (route === '/api/workspace-archives/saved/restore' && method === 'POST') { calls.push([route, options]); rows.push(original); sides.push({ id: 'side' }); status.codex = { id: 'codex', transport: 'local' }; status.side = { id: 'side', transport: 'local' }; return json({ archive: { id: 'saved', restoredAt: 'now' }, workspace: original }); }
  } });
  await h.call(crew => crew.saveWorkspace(original.id, { displayName: '新工作区', mouseName: '新鼠' }));
  assert.equal(h.workspaces()[0].displayName, '新工作区'); assert.equal(calls[0][1].method, 'PATCH'); assert.equal(JSON.parse(calls[0][1].body).mouseName, '新鼠');
  await assert.rejects(h.call(crew => crew.archiveWorkspace(original.id)), error => error.code === 'workspace_busy');
  assert.equal(h.workspaces().length, 1); assert.ok(h.agents().codex);
  rejectArchive = false; await h.call(crew => crew.archiveWorkspace(original.id));
  assert.equal(h.workspaces().length, 0); assert.equal(h.agents().codex, undefined); assert.equal(h.avatars().side, undefined);
  assert.equal((await h.call(crew => crew.readWorkspaceArchives())).archives[0].id, 'saved');
  await h.call(crew => crew.restoreWorkspace('saved'));
  assert.equal(h.workspaces()[0].id, original.id); assert.ok(h.agents().codex); assert.equal(calls.at(-1)[1].method, 'POST');
});

const three = () => Object.fromEntries(['a', 'b', 'c'].map(id => [id, { id, runner: 'pi', state: 'idle' }]));
async function batchHarness(t, options = {}) {
  const batches = [];
  const h = await harness(t, { initialStatus: three(), ...options, reply: ({ route }) => route === '/api/agents/seats' ? new Promise(resolve => batches.push(resolve)) : undefined });
  return Object.assign(h, { batches,
    async batch(value) { assert.ok(batches.length, 'a batch request is pending'); while (batches.length) await h.run(() => batches.shift()(json(value))); },
    async batchFails(error) { assert.ok(batches.length, 'a batch request is pending'); while (batches.length) await h.run(() => batches.shift()(json({ error: error.message }, error.status))); } });
}
const seatsOf = ids => Object.fromEntries(ids.map(id => [id, { ...pi, id, displayName: `Seat ${id}` }]));

test('a status round wanting several seats asks once for all of them', async t => {
  const h = await batchHarness(t);
  assert.equal(h.batches.length, 1);
  assert.deepEqual(h.pendingSeats(), []);
  await h.batch(seatsOf(['a', 'b', 'c']));
  assert.deepEqual(['a', 'b', 'c'].map(id => h.agents()[id].displayName), ['Seat a', 'Seat b', 'Seat c']);
  assert.equal(h.agents().b.model, 'old-pi-model');
  await h.poll();
  assert.equal(h.batches.length, 0);
  assert.deepEqual(h.pendingSeats(), []);
  await h.poll({ ...three(), c: { id: 'c', runner: 'pi', state: 'idle', lastBrainSwitch: { at: '2026-01-01T00:00:00.000Z' } } });
  assert.equal(h.batches.length, 0);
  assert.deepEqual(h.pendingSeats(), ['/api/agents/c/seat']);
});

test('a device without the batch route answers 404 and every wanted window is asked alone', async t => {
  const h = await batchHarness(t);
  await h.batchFails(Object.assign(Error('HTTP 404'), { status: 404 }));
  assert.deepEqual(h.pendingSeats().sort(), ['/api/agents/a/seat', '/api/agents/b/seat', '/api/agents/c/seat']);
  while (h.pendingSeats().length) { const id = h.pendingSeats()[0].split('/')[3]; await h.seat({ ...pi, displayName: `Alone ${id}` }); }
  assert.deepEqual(['a', 'b', 'c'].map(id => h.agents()[id].displayName), ['Alone a', 'Alone b', 'Alone c']);
  assert.equal(h.crew().notice, '');
});

test('a window missing from the batch is not marked read and is asked again next round', async t => {
  const h = await batchHarness(t);
  await h.batch(seatsOf(['a', 'b']));
  assert.equal(h.agents().a.displayName, 'Seat a');
  assert.equal(h.agents().c.displayName, undefined);
  await h.poll();
  assert.deepEqual(h.pendingSeats(), ['/api/agents/c/seat']);
});

test('a batch entry for a window removed meanwhile is dropped and other batch failures surface', async t => {
  const h = await batchHarness(t);
  await h.poll({ a: three().a, b: three().b });
  await h.batch(seatsOf(['a', 'b', 'c']));
  assert.equal(h.agents().c, undefined);
  await h.poll(three());
  assert.deepEqual(h.pendingSeats(), ['/api/agents/c/seat']);
  await h.seat({ ...pi, displayName: 'Back c' });
  assert.equal(h.agents().c.displayName, 'Back c');
  await h.call(crew => crew.saveName('a', 'Renamed'));
  await h.batchFails(Object.assign(Error('后台没读到窗口设置'), { status: 500 }));
  assert.equal(h.crew().notice, '后台没读到窗口设置');
  assert.deepEqual(h.pendingSeats(), []);
});

test('an older batch reply arriving after a newer single read leaves that window and its read mark alone', async t => {
  const h = await batchHarness(t);
  await h.batch(seatsOf(['a', 'b', 'c']));
  await h.call(crew => crew.saveName('b', 'Renamed'));
  assert.equal(h.batches.length, 1);
  const switched = { ...three(), a: { id: 'a', runner: 'pi', state: 'idle', lastBrainSwitch: { at: '2026-01-01T00:00:00.000Z' } } };
  await h.poll(switched);
  assert.deepEqual(h.pendingSeats(), ['/api/agents/a/seat']);
  await h.seat({ ...pi, id: 'a', displayName: 'Seat a', pi: { model: 'new-pi-model' } });
  assert.equal(h.agents().a.model, 'new-pi-model');
  await h.batch({ ...seatsOf(['a', 'c']), b: { ...pi, id: 'b', displayName: 'Renamed' } });
  assert.equal(h.agents().a.model, 'new-pi-model');
  assert.equal(h.agents().b.displayName, 'Renamed');
  await h.poll(switched);
  assert.equal(h.batches.length, 0);
  assert.deepEqual(h.pendingSeats(), []);
});

test('an older single read arriving after a newer batch reply leaves that window and its read mark alone', async t => {
  const h = await batchHarness(t);
  await h.batch(seatsOf(['a', 'b', 'c']));
  const switched = (at, ids) => ({ ...three(), ...Object.fromEntries(ids.map(id => [id, { id, runner: 'pi', state: 'idle', lastBrainSwitch: { at } }])) });
  await h.poll(switched('2026-01-01T00:00:00.000Z', ['a']));
  assert.deepEqual(h.pendingSeats(), ['/api/agents/a/seat']);
  const later = switched('2026-01-02T00:00:00.000Z', ['a', 'b']);
  await h.poll(later);
  assert.equal(h.batches.length, 1);
  await h.batch({ ...seatsOf(['c']), a: { ...pi, id: 'a', displayName: 'Batch a' }, b: { ...pi, id: 'b', displayName: 'Batch b' } });
  assert.equal(h.agents().a.displayName, 'Batch a');
  await h.seat({ ...pi, id: 'a', displayName: 'Single a' });
  assert.equal(h.agents().a.displayName, 'Batch a');
  await h.poll(later);
  assert.equal(h.batches.length, 0);
  assert.deepEqual(h.pendingSeats(), []);
});
