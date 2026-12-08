import test from 'node:test';
import assert from 'node:assert/strict';
import { createOnboardingProgress, onboardingKey, initialOnboarding, shouldStartOnboarding } from '../src/onboardingProgress.js';
import { onboardingModels } from '../src/onboardingModels.js';
import { createDeviceSource } from '../src/deviceSource.js';

const local = { id: 'local', kind: 'local', state: 'ready' };
for (const other of [false, true]) for (const windows of [0, 2, null]) for (const connecting of [false, true]) {
  test(`first run: other=${other} windows=${windows} connecting=${connecting}`, () => {
    const devices = [{ ...local, state: connecting && !other ? 'connecting' : 'ready' }, ...(other ? [{ id: 'remote', kind: 'ssh', state: connecting ? 'connecting' : 'ready' }] : [])];
    assert.equal(shouldStartOnboarding({ record: null, devices, localId: 'local', agentsReady: windows !== null, windowCount: windows }), !other && windows === 0 && !connecting);
  });
}
for (const state of ['active', 'skipped', 'done']) test(`existing ${state} record wins over first-run conditions`, () => {
  assert.equal(shouldStartOnboarding({ record: { ...initialOnboarding(), state }, devices: [], localId: 'local', agentsReady: false, windowCount: null }), state === 'active');
});
test('unknown list, local state and failed roster cannot trigger onboarding', () => {
  const input = { record: null, devices: [local], localId: 'local', agentsReady: true, windowCount: 0 };
  assert.equal(shouldStartOnboarding({ ...input, deviceError: 'read failed' }), false);
  assert.equal(shouldStartOnboarding({ ...input, devices: [] }), false);
  assert.equal(shouldStartOnboarding({ ...input, devices: [{ ...local, state: 'offline' }] }), false);
});
test('progress owns storage, sanitizes persisted fields and resumes selection, skip and done', () => {
  const data = new Map(), storage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
  const store = createOnboardingProgress(() => storage), observed = [];
  const stop = store.subscribe(value => observed.push(value));
  const active = { ...initialOnboarding(), step: 'model', deviceId: 'remote', workspaceId: 'companion', token: 'never-store', model: { provider: 'claude', authType: 'oauth', claudeAccountId: 'account-1', metered: false, key: 'never-store' } };
  store.save(active);
  assert.doesNotMatch(data.get(onboardingKey), /never-store|token/);
  assert.equal(data.size, 1);
  const reopened = createOnboardingProgress(() => storage);
  assert.equal(reopened.read().step, 'model');
  assert.equal(reopened.read().model.claudeAccountId, 'account-1');
  store.save({ ...store.read(), state: 'skipped' });
  assert.equal(createOnboardingProgress(() => storage).read().state, 'skipped');
  store.save({ ...store.read(), state: 'done' });
  assert.equal(createOnboardingProgress(() => storage).read().state, 'done');
  assert.equal(observed.length, 3); stop();
});
test('wake selection resumes file items only, preserves write progress and accepts old records', () => {
  let raw; const storage = { getItem: () => raw, setItem: (_key, value) => { raw = value; } };
  const store = createOnboardingProgress(() => storage);
  const file = { name: 'notes.md', mode: 'file', path: '/device/notes.md', maxBytes: 9000 };
  store.save({ ...initialOnboarding(), wakeItems: [file, { name: 'command', mode: 'command', command: ['echo', 'x'] }], wakeStatus: 'pending' });
  assert.deepEqual(createOnboardingProgress(() => storage).read().wakeItems, [file]);
  assert.equal(createOnboardingProgress(() => storage).read().wakeStatus, 'pending');
  store.save({ ...store.read(), wakeStatus: 'saved', sessionRefresh: 'pending' });
  assert.equal(createOnboardingProgress(() => storage).read().wakeStatus, 'saved');
  const old = { ...initialOnboarding() }; delete old.wakeItems; delete old.wakeStatus; raw = JSON.stringify(old);
  assert.equal(createOnboardingProgress(() => storage).read().wakeStatus, 'none');
  assert.deepEqual(createOnboardingProgress(() => storage).read().wakeItems, []);
});

test('handoff selection resumes all modes and old progress leaves the workspace default unchosen', () => {
  let raw; const storage = { getItem: () => raw, setItem: (_key, value) => { raw = value; } };
  const store = createOnboardingProgress(() => storage);
  for (const compactKind of ['work', 'companion', 'work-companion']) {
    store.save({ ...initialOnboarding(), compactKind });
    assert.equal(createOnboardingProgress(() => storage).read().compactKind, compactKind);
  }
  for (const compactKind of [undefined, 'other']) {
    raw = JSON.stringify({ ...initialOnboarding(), compactKind });
    assert.equal(createOnboardingProgress(() => storage).read().compactKind, null);
  }
});

test('vector progress resumes without persisting a key or a form draft', () => {
  let raw;
  const storage = { getItem: () => raw, setItem: (_key, value) => { raw = value; } };
  const store = createOnboardingProgress(() => storage);
  store.save({ ...initialOnboarding(), step: 'vector', compactKind: 'work-companion', apiKey: 'invented-never-store', draft: { apiKey: 'invented-never-store' } });
  const resumed = createOnboardingProgress(() => storage).read();
  assert.equal(resumed.step, 'vector'); assert.equal(resumed.compactKind, 'work-companion');
  assert.doesNotMatch(raw, /invented-never-store|apiKey|draft/);
});

test('unavailable storage retains this session; invalid stored data is not a fresh install', () => {
  const store = createOnboardingProgress(() => { throw Error('denied'); });
  assert.equal(store.read(), null);
  store.save(initialOnboarding());
  assert.equal(store.read().state, 'active');
  for (const raw of ['{', '{"version":2}', 'null']) {
    const bad = createOnboardingProgress(() => ({ getItem: () => raw }));
    assert.equal(shouldStartOnboarding({ record: bad.read(), devices: [local], localId: 'local', agentsReady: true, windowCount: 0 }), false);
  }
});
test('subscriptions exclude API credentials, Claude accounts retain ids, API requires usable stored key', () => {
  const result = onboardingModels([
    { id: 'claude', name: 'Claude', authTypes: ['oauth'], loggedIn: true, credential: 'claude', accounts: [{ id: 'one', name: 'One', loggedIn: true }, { id: 'two', loggedIn: false }] },
    { id: 'openai', name: 'OpenAI', authTypes: ['oauth', 'api_key'], credential: 'key', loggedIn: true },
    { id: 'environment', authTypes: ['api_key'], credential: 'environment', loggedIn: true },
    { id: 'logged-out', authTypes: ['oauth'], loggedIn: false },
  ]);
  assert.deepEqual(result.subscriptions.map(row => row.key), ['claude', 'claude:one']);
  assert.equal(result.subscriptions[1].model.claudeAccountId, 'one');
  assert.deepEqual(result.apis.map(row => row.key), ['openai']);
  assert.equal(result.apis[0].model.metered, true);
});
test('model rows name known providers the way later onboarding pages do; unknown ones keep the backend name or id', () => {
  const result = onboardingModels([
    { id: 'openai-codex', name: 'OpenAI Codex (legacy)', authTypes: ['oauth'], loggedIn: true, credential: 'stored' },
    { id: 'kimi-coding', name: 'Kimi For Coding', authTypes: ['api_key'], credential: 'key', loggedIn: true },
    { id: 'custom-api', name: 'Custom Cloud', authTypes: ['api_key'], credential: 'key', loggedIn: true },
    { id: 'bare-api', authTypes: ['api_key'], credential: 'key', loggedIn: true },
    { id: 'constructor', name: 'Example Provider', authTypes: ['api_key'], credential: 'key', loggedIn: true },
    { id: 'hasOwnProperty', authTypes: ['api_key'], credential: 'key', loggedIn: true },
    { id: 'toString', authTypes: ['oauth'], loggedIn: true, credential: 'stored' },
  ]);
  assert.deepEqual(result.subscriptions.map(row => row.name), ['Codex（旧登录）', 'toString']);
  assert.deepEqual(result.apis.map(row => row.name), ['Kimi', 'Custom Cloud', 'bare-api', 'Example Provider', 'hasOwnProperty']);
});
test('device source peers method is App-level, not a remote bridge capability; failures are values', async t => {
  let count = 0;
  const bridge = { listDevices: async () => ({ ok: true, value: [local, { id: 'remote', kind: 'ssh' }] }), listTailscalePeers: async () => { count++; return { ok: true, value: { state: 'ok', peers: [] } }; } };
  const source = createDeviceSource(bridge); t.after(source.dispose); await source.ready;
  assert.equal(source.localBridge('local').listTailscalePeers, undefined);
  assert.equal(source.localBridge('remote').listTailscalePeers, undefined);
  assert.deepEqual(await source.listTailscalePeers(), { state: 'ok', peers: [] });
  assert.equal(count, 1);
  bridge.listTailscalePeers = async () => { throw Error('private-error'); };
  assert.deepEqual(await source.listTailscalePeers(), { state: 'error' });
});
for (const state of ['active', 'skipped', 'done']) for (const step of ['device', 'workspace', 'model', 'docs', 'build', 'vector', 'guide']) {
  for (const guide of step === 'guide' ? ['receipt', 'intro', 'tour'] : ['receipt']) {
    for (const tourStep of guide === 'tour' ? [1, 2, 3, 4, 5, 6, 7] : [1]) {
      test(`resume ${state}/${step}/${guide}/${tourStep} preserves the single record`, () => {
        let raw;
        const storage = { getItem: () => raw, setItem: (_key, value) => { raw = value; } };
        const store = createOnboardingProgress(() => storage);
        const saved = store.save({ ...initialOnboarding(), state, step, guide, tourStep, mainWindowId: 'main', mainAgent: 'set', sessionRefresh: 'requested', sessionBefore: 'before' });
        const resumed = createOnboardingProgress(() => storage).read();
        assert.deepEqual(resumed, saved);
        assert.equal(shouldStartOnboarding({ record: resumed }), state === 'active');
      });
    }
  }
}
for (const patch of [{ step: 'next' }, { step: 'guide', guide: 'unknown' }, { step: 'guide', guide: 'tour', tourStep: 0 }, { step: 'guide', guide: 'tour', tourStep: 8 }]) {
  test(`bad old or guide progress fails closed: ${JSON.stringify(patch)}`, () => {
    const store = createOnboardingProgress(() => ({ getItem: () => JSON.stringify({ ...initialOnboarding(), ...patch }) }));
    assert.equal(store.read().state, 'unavailable');
    assert.equal(shouldStartOnboarding({ record: store.read() }), false);
  });
}
