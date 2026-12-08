import test from 'node:test';
import assert from 'node:assert/strict';
import { createCrewStatus } from '../src/crewStatus.js';


function rig({ status, sides = [], selected = null, single = {} }) {
  const calls = [];
  let selection = selected, sidesValue = sides, known = [], agents = {};
  const api = async route => {
    calls.push(route);
    if (route === '/api/agents/status' || route === '/api/agents/status?scope=active') return structuredClone(status);
    const match = /^\/api\/agents\/([^/]+)\/status$/.exec(route);
    if (!match) throw Error('unexpected route ' + route);
    const answer = single[decodeURIComponent(match[1])];
    if (!answer) throw Object.assign(new Error('HTTP 404'), { status: 404 });
    return structuredClone(answer);
  };
  const load = createCrewStatus({
    api, refresh: (name, read, onResult) => read().then(onResult),
    revision: () => 1, readSides: async () => sidesValue, currentSides: () => sidesValue,
    live: { mark: () => 1, prune() {}, update() {}, needsActivation: () => false, activate() {}, statusDown() {} },
    activeId: () => selection, loadProfile() {}, avatars: { sync() {} }, loadAvatars() {},
    seatReads: { read() {} }, seatKey: 'k',
    setKnown: ids => { known = [...ids]; },
    setAgents: update => { agents = update(agents); }, setAgentsReady() {}, setTransport() {}, setQuotas() {},
  });
  return { load, calls, known: () => known, agents: () => agents, select: id => { selection = id; } };
}

const row = (id, displayName) => ({ id, displayName, state: 'idle' });

test('正看着的收起副窗下一次读状态还在名单里，切走以后才消失', async () => {
  const r = rig({
    status: { main: row('main', '主鼠'), other: row('other', '别的窗') },
    selected: 'side-old',
    single: { 'side-old': row('side-old', '主鼠 · 八天前那条线') },
  });
  await r.load();
  assert.ok(r.calls.includes('/api/agents/side-old/status'), 'its own status is read separately');
  assert.ok(r.known().includes('side-old'), 'still listed while she looks at it');
  assert.equal(r.agents()['side-old'].displayName, '主鼠 · 八天前那条线');

  await r.load();
  assert.ok(r.known().includes('side-old'), 'a second poll keeps it too');

  r.select('main');
  r.calls.length = 0;
  await r.load();
  assert.equal(r.calls.includes('/api/agents/side-old/status'), false, 'no extra read once she looks elsewhere');
  assert.equal(r.known().includes('side-old'), false, 'the next poll after switching away drops it');
});

test('正看着的窗口单读回 404 就不留', async () => {
  const r = rig({ status: { main: row('main', '主鼠') }, selected: 'side-gone' });
  await r.load();
  assert.equal(r.calls.includes('/api/agents/side-gone/status'), true);
  assert.equal(r.known().includes('side-gone'), false);
});

test('回包里本来就有它、或者正看着的是别的窗口，都不多读一次', async () => {
  const r = rig({ status: { main: row('main', '主鼠'), other: row('other', '别的窗') }, selected: 'other' });
  await r.load();
  assert.equal(r.calls.some(route => /^\/api\/agents\/(?!status)/.test(route)), false, 'no per-window read');
});