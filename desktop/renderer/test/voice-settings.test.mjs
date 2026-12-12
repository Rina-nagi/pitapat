import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, all, click, dispatch, failOnConsoleErrors, load, mount, replaceGlobal, settled, submit, type } from './dom-harness.mjs';

const h = React.createElement;
const VoiceSettings = load('VoiceSettings.jsx');
const inventedKey = 'invented-voice-key-for-tests-only-531';
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const setTimer = globalThis.setTimeout;

failOnConsoleErrors();

const catalogOf = (stt, tts) => ({ stt: { default: stt[0].id, options: stt }, tts: { default: tts[0].id, options: tts } });
const ACME = { id: 'acme', name: 'Acme Voice', canTranscribe: true, canSpeak: true,
  catalog: catalogOf([{ id: 'ear-a', name: 'Acme Ear A' }, { id: 'ear-b', name: 'Acme Ear B' }], [{ id: 'mouth-a', name: 'Acme Mouth A' }, { id: 'mouth-b', name: 'Acme Mouth B' }]) };
const ORBIT = { id: 'orbit', name: 'Orbit', canTranscribe: true, canSpeak: true, regions: [{ id: 'east', name: '东区版' }, { id: 'west', name: '西区版' }],
  catalog: catalogOf([{ id: 'orbit-ear', name: 'Orbit Ear' }], [{ id: 'orbit-mouth', name: 'Orbit Mouth' }, { id: 'orbit-mouth-hd', name: 'Orbit Mouth HD' }]) };
const models = patch => ({ state: 'missing', downloaded: 0, total: 240193589, bytesPerSecond: 0, error: null, ...patch });

function backend({ stt = 'local', tts = 'acme', keys = {}, regions = {}, picks = {}, model = models(), error = null } = {}) {
  const state = { stt, tts, keys: { ...keys }, regions: { ...regions }, picks: { ...picks }, model, error };
  const regionOf = provider => provider.regions ? state.regions[provider.id] || provider.regions[0].id : null;
  const slot = (provider, region = regionOf(provider)) => provider.regions ? `${provider.id}/${region}` : provider.id;
  const snapshot = () => ({
    stt: state.stt, tts: state.tts, error: state.error, models: state.model,
    providers: [ACME, ORBIT].map(({ regions: places, catalog, ...provider }) => ({ ...provider, hasKey: !!state.keys[slot({ ...provider, regions: places })],
      catalog: Object.fromEntries(Object.entries(catalog).map(([kind, { default: fallback, options }]) => [kind, { options, current: state.picks[provider.id]?.[kind] ?? fallback }])),
      ...(places ? { region: regionOf({ ...provider, regions: places }), regions: places.map(place => ({ ...place, hasKey: !!state.keys[slot({ ...provider, regions: places }, place.id)] })) } : {}) })),
  });
  const failure = (status, code, message) => Object.assign(new Error(message), { status, code });
  const routes = {
    'GET /api/voice/settings': () => snapshot(),
    'PUT /api/voice/settings': ({ body }) => {
      for (const kind of ['stt', 'tts']) if (body[kind] !== undefined) {
        const provider = [ACME, ORBIT].find(item => item.id === body[kind]);
        if (provider && !state.keys[slot(provider)]) throw failure(400, 'no_key', `用 ${provider.name} 要先填 key。`);
        state[kind] = body[kind];
      }
      return snapshot();
    },
    'GET /api/voice/models': () => state.model,
    'POST /api/voice/models/download': () => (state.model = models({ state: 'downloading' })),
  };
  const calls = [], gates = [];
  const handle = (route, options) => {
    const method = options.method || 'GET', [path, query] = route.split('?');
    const exact = routes[`${method} ${path}`];
    if (exact) return exact(options);
    const [, id, tail] = path.match(/^\/api\/voice\/providers\/([^/]+)(\/key)?$/);
    const provider = [ACME, ORBIT].find(item => item.id === decodeURIComponent(id));
    if (tail && method === 'PUT') {
      if (state.reject) throw failure(422, 'key_unauthorized', state.reject);
      const region = options.body.region ?? regionOf(provider);
      state.keys[slot(provider, region)] = options.body.apiKey;
      if (provider.regions) state.regions[provider.id] = region;
      return snapshot();
    }
    if (tail && method === 'DELETE') {
      const region = new URLSearchParams(query).get('region') ?? regionOf(provider);
      delete state.keys[slot(provider, region)];
      const changed = state.stt === provider.id && regionOf(provider) === (region ?? null) ? ['stt'] : [];
      if (changed.length) state.stt = 'local';
      return { ...snapshot(), changed };
    }
    const { region, sttModel, ttsModel } = options.body;
    if (state.refuseModel && (sttModel ?? ttsModel) !== undefined) throw failure(400, 'voice_model_unknown', state.refuseModel);
    if (region !== undefined) {
      if (!state.keys[slot(provider, region)]) throw failure(400, 'no_key', `${provider.name} 这个地区还没填 key。`);
      state.regions[provider.id] = region;
    }
    for (const [kind, id] of [['stt', sttModel], ['tts', ttsModel]]) if (id !== undefined) state.picks[provider.id] = { ...state.picks[provider.id], [kind]: id };
    return snapshot();
  };
  const api = async (route, options = {}) => {
    calls.push({ method: options.method || 'GET', route, body: options.body });
    if (gates.length) await gates.shift().promise;
    const result = handle(route, options);
    if (options.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    return result;
  };
  return { state, calls, gates, api, writes: () => calls.filter(call => call.method !== 'GET') };
}

const sectionOf = (root, kind) => root.querySelector(`[aria-labelledby="settings-voice-${kind}-title"]`);
const labelOf = node => node.textContent.replace(/^… /, '').trim();
const press = async (root, label) => {
  const target = all(root, 'button').find(node => labelOf(node) === label);
  assert.ok(target, `button ${label}`);
  await click(target); await settled();
};
const pressed = section => all(section, '[aria-labelledby$="-service"] button').filter(node => node.getAttribute('aria-pressed') === 'true').map(labelOf);
const keyField = section => section.querySelector('input[type="password"]');

async function fixture(t, options, props = {}) {
  const fake = backend(options);
  const view = await mount(h(VoiceSettings, { api: fake.api, disabled: false, ...props })); t.after(view.unmount); await settled();
  return { ...fake, view, root: view.container, stt: () => sectionOf(view.container, 'stt'), tts: () => sectionOf(view.container, 'tts') };
}

test('a provider without a key shows its key box and is only put in use after the key is verified', async t => {
  const f = await fixture(t);
  assert.deepEqual(pressed(f.stt()), ['本机']);
  assert.deepEqual(all(f.stt(), '[aria-labelledby$="-service"] button').map(labelOf), ['本机', 'Acme Voice', 'Orbit']);
  await press(f.stt(), 'Acme Voice');
  assert.deepEqual(f.writes(), [], 'picking a provider without a key writes nothing');
  assert.deepEqual(pressed(f.stt()), ['Acme Voice']); assert.equal(keyField(f.stt()).value, '');
  assert.equal(all(f.stt(), 'button').find(node => labelOf(node) === '保存').disabled, true);

  const gate = deferred(); f.gates.push(gate);
  await type(keyField(f.stt()), inventedKey); await submit(f.stt().querySelector('form')); await settled();
  assert.match(f.stt().textContent, /正在验证 key…/);
  assert.equal(keyField(f.stt()).disabled, true);
  assert.ok(all(f.stt(), 'button').every(node => node.disabled), 'service options, region and save are locked while verifying');
  await settled(() => gate.resolve());
  assert.deepEqual(f.writes().map(({ method, route, body }) => [method, route, body]), [
    ['PUT', '/api/voice/providers/acme/key', { apiKey: inventedKey }],
    ['PUT', '/api/voice/settings', { stt: 'acme' }],
  ]);
  assert.equal(f.state.stt, 'acme'); assert.deepEqual(pressed(f.stt()), ['Acme Voice']);
  assert.match(f.stt().textContent, /✓ 已填/); assert.match(f.tts().textContent, /✓ 已填/, 'one key per provider shows in both sections');
  assert.equal(f.root.innerHTML.includes(inventedKey), false);
});

test('a rejected key shows the backend sentence verbatim, keeps the draft and leaves the old provider in use', async t => {
  const f = await fixture(t); f.state.reject = 'key 不对，没有保存。';
  await press(f.stt(), 'Acme Voice'); await type(keyField(f.stt()), inventedKey); await submit(f.stt().querySelector('form')); await settled();
  assert.equal(f.stt().querySelector('[role="alert"]').textContent, 'key 不对，没有保存。');
  assert.equal(keyField(f.stt()).value, inventedKey); assert.equal(keyField(f.stt()).getAttribute('aria-invalid'), 'true');
  assert.equal(f.state.stt, 'local'); assert.deepEqual(f.writes().map(call => call.route), ['/api/voice/providers/acme/key']);
  assert.doesNotMatch(f.stt().textContent, /正在验证/);
});

test('replacing a saved key and cancelling goes back to the saved line without writing', async t => {
  const f = await fixture(t, { stt: 'acme', keys: { acme: 'old' } });
  await press(f.stt(), '更换');
  assert.equal(keyField(f.stt()).placeholder, '新的 key');
  await press(f.stt(), '取消');
  assert.match(f.stt().textContent, /✓ 已填/); assert.deepEqual(f.writes(), []);
});

test('deleting a key used by both sections names both effects, then speech-to-text falls back to local and the speech box empties', async t => {
  const f = await fixture(t, { stt: 'acme', tts: 'acme', keys: { acme: 'old' } });
  await press(f.stt(), '删除');
  const dialog = f.root.querySelector('dialog');
  assert.equal(dialog.querySelector('h2').textContent, '删除 Acme Voice key？');
  assert.match(dialog.textContent, /删除后转文字换回本机，打电话念不出声。/);
  assert.equal(document.activeElement?.textContent, '取消');
  await press(dialog, '删除 key');
  assert.equal(f.root.querySelector('dialog'), null);
  assert.deepEqual(f.writes().map(({ method, route }) => [method, route]), [['DELETE', '/api/voice/providers/acme/key']]);
  assert.deepEqual(pressed(f.stt()), ['本机']); assert.match(f.stt().textContent, /本机模型/);
  assert.deepEqual(pressed(f.tts()), ['Acme Voice']); assert.equal(keyField(f.tts()).value, '');
});

test('a regional provider keeps one key per region: an empty region opens a box, a filled region is switched to directly', async t => {
  const f = await fixture(t, { tts: 'orbit', keys: { 'orbit/east': 'east-key' } });
  assert.match(f.tts().textContent, /✓ 已填/);
  await press(f.tts(), '西区版');
  assert.deepEqual(f.writes(), []); assert.equal(keyField(f.tts()).value, '');
  await type(keyField(f.tts()), inventedKey); await submit(f.tts().querySelector('form')); await settled();
  assert.deepEqual(f.writes().at(-1), { method: 'PUT', route: '/api/voice/providers/orbit/key', body: { apiKey: inventedKey, region: 'west' } });
  assert.equal(f.state.regions.orbit, 'west'); assert.match(f.tts().textContent, /✓ 已填/);
  await press(f.tts(), '东区版');
  assert.deepEqual(f.writes().at(-1), { method: 'PUT', route: '/api/voice/providers/orbit', body: { region: 'east' } });
  await press(f.tts(), '删除'); await press(f.root.querySelector('dialog'), '删除 key');
  assert.equal(f.writes().at(-1).route, '/api/voice/providers/orbit/key?region=east');
});

const modelField = section => section.querySelector('select');
const modelNames = section => all(modelField(section), 'option').map(node => node.textContent);
const chooseModel = async (section, id) => {
  const node = modelField(section), setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
  await act(async () => { setter.call(node, id); node.dispatchEvent(new Event('change', { bubbles: true })); });
  await settled();
};

test('each online provider lists its own models with the one in use selected; one model still shows; local shows no list', async t => {
  const f = await fixture(t, { stt: 'acme', tts: 'orbit', keys: { acme: 'k', 'orbit/east': 'k' }, picks: { acme: { stt: 'ear-b' } } });
  assert.deepEqual(modelNames(f.stt()), ['Acme Ear A', 'Acme Ear B']); assert.equal(modelField(f.stt()).value, 'ear-b');
  assert.equal(document.getElementById(modelField(f.stt()).getAttribute('aria-labelledby')).textContent, '模型');
  assert.deepEqual(modelNames(f.tts()), ['Orbit Mouth', 'Orbit Mouth HD']); assert.equal(modelField(f.tts()).value, 'orbit-mouth');
  await press(f.stt(), 'Orbit');
  assert.deepEqual(modelNames(f.stt()), ['Orbit Ear']); assert.equal(modelField(f.stt()).value, 'orbit-ear');
  await press(f.stt(), '本机');
  assert.equal(modelField(f.stt()), null); assert.match(f.stt().textContent, /本机模型/);
});

test('picking another model saves only that, locks the section while saving and keeps a provider picked before its key on screen', async t => {
  const f = await fixture(t);
  await press(f.stt(), 'Acme Voice');
  const gate = deferred(); f.gates.push(gate);
  await chooseModel(f.stt(), 'ear-b');
  assert.equal(modelField(f.stt()).value, 'ear-b'); assert.equal(modelField(f.stt()).disabled, true);
  assert.ok(all(f.stt(), '[aria-labelledby$="-service"] button').every(node => node.disabled), 'service options are locked while the model saves');
  await settled(() => gate.resolve());
  assert.deepEqual(f.writes().map(({ method, route, body }) => [method, route, body]), [['PUT', '/api/voice/providers/acme', { sttModel: 'ear-b' }]]);
  assert.deepEqual(f.state.picks, { acme: { stt: 'ear-b' } }); assert.equal(f.state.stt, 'local', 'a model pick does not put the provider in use');
  assert.deepEqual(pressed(f.stt()), ['Acme Voice']); assert.ok(keyField(f.stt()), 'the key box of the picked provider is still there');
  assert.equal(modelField(f.stt()).value, 'ear-b'); assert.equal(modelField(f.stt()).disabled, false);
  await chooseModel(f.tts(), 'mouth-b');
  assert.deepEqual(f.writes().at(-1), { method: 'PUT', route: '/api/voice/providers/acme', body: { ttsModel: 'mouth-b' } });
  assert.equal(modelField(f.tts()).value, 'mouth-b'); assert.equal(modelField(f.stt()).value, 'ear-b');
});

test('a refused model goes back to the one in use and shows the backend sentence under the list; the next pick clears it', async t => {
  const f = await fixture(t, { stt: 'acme', keys: { acme: 'k' } });
  f.state.refuseModel = 'Acme Voice 没有这个转文字模型。';
  await chooseModel(f.stt(), 'ear-b');
  assert.equal(modelField(f.stt()).value, 'ear-a'); assert.deepEqual(f.state.picks, {});
  const alerts = all(f.stt(), '[role="alert"]');
  assert.deepEqual(alerts.map(node => node.textContent), ['Acme Voice 没有这个转文字模型。']);
  assert.equal(alerts[0].closest('.voice-block'), modelField(f.stt()).closest('.voice-block'), 'the sentence sits with the list, not under the key');
  f.state.refuseModel = null;
  await chooseModel(f.stt(), 'ear-b');
  assert.equal(f.stt().querySelector('[role="alert"]'), null); assert.equal(modelField(f.stt()).value, 'ear-b');
});

test('the local model shows download progress, polls only while downloading and stops when the page goes away', async t => {
  const timers = new Map(), clearTimer = globalThis.clearTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...rest) => {
    if (ms !== 1000) return setTimer(fn, ms, ...rest);
    const id = { poll: timers.size }; timers.set(id, fn); return id;
  });
  t.mock.method(globalThis, 'clearTimeout', id => { if (!timers.delete(id)) clearTimer(id); });
  const tick = async () => { const [id, fn] = timers.entries().next().value; timers.delete(id); await settled(fn); };
  const f = await fixture(t, { model: models({ downloaded: 96400000 }) });
  assert.match(f.stt().textContent, /已下 96 \/ 240 MB/); assert.equal(timers.size, 0);
  await press(f.stt(), '继续下载');
  assert.equal(timers.size, 1);
  f.state.model = models({ state: 'downloading', downloaded: 120000000, bytesPerSecond: 4200000 });
  await tick();
  assert.match(f.stt().textContent, /120 \/ 240 MB · 4\.2 MB\/s/); assert.equal(f.stt().querySelector('progress').value, 120000000);
  f.state.model = models({ state: 'broken', downloaded: 120000000, error: '模型没写进本机磁盘，看看剩余空间和目录权限。' });
  await tick();
  assert.match(f.stt().textContent, /模型没写进本机磁盘/); assert.equal(timers.size, 0, 'polling stops once the download is no longer running');
  await press(f.stt(), '重试'); assert.equal(timers.size, 1);
  await f.view.unmount(); assert.equal(timers.size, 0, 'leaving the page stops polling');
});

test('leaving while a key is being verified and coming back shows the backend state, not a stuck verifying line', async t => {
  const fake = backend();
  const gate = deferred();
  const first = await mount(h(VoiceSettings, { api: fake.api, disabled: false })); await settled();
  await press(sectionOf(first.container, 'stt'), 'Acme Voice');
  await type(keyField(sectionOf(first.container, 'stt')), inventedKey);
  fake.gates.push(gate);
  await submit(sectionOf(first.container, 'stt').querySelector('form')); await settled();
  assert.match(first.container.textContent, /正在验证 key…/);
  await first.unmount();
  await act(async () => gate.resolve());
  const again = await mount(h(VoiceSettings, { api: fake.api, disabled: false })); t.after(again.unmount); await settled();
  assert.doesNotMatch(again.container.textContent, /正在验证/);
  assert.equal(fake.state.keys.acme, inventedKey, 'the backend finished the save on its own');
  assert.deepEqual(pressed(sectionOf(again.container, 'stt')), ['本机'], 'the provider was not switched because the page left before the second step');
});

test('an unreadable settings file shows the backend sentence on top, a failed read offers a retry', async t => {
  const f = await fixture(t, { error: '语音设置文件读不了或权限不对，已按没配置处理。' });
  const firstAlert = f.stt().querySelector('.voice-settings > [role="alert"]');
  assert.equal(firstAlert?.textContent, '语音设置文件读不了或权限不对，已按没配置处理。');
  assert.equal(f.tts().querySelector('.voice-settings > [role="alert"]'), null);

  const down = backend();
  let offline = true;
  const api = (...args) => { if (!offline) return down.api(...args); offline = false; return Promise.reject(new Error('offline')); };
  const view = await mount(h(VoiceSettings, { api, disabled: false })); t.after(view.unmount); await settled();
  assert.match(sectionOf(view.container, 'stt').textContent, /语音设置没读到。/);
  await press(sectionOf(view.container, 'stt'), '重新读取');
  assert.deepEqual(pressed(sectionOf(view.container, 'stt')), ['本机']);
});

test('arriving from a call scrolls to the asked section once per navigation and keeps it on top while the page above grows', async t => {
  const scrolled = [], observers = [];
  replaceGlobal(t, 'ResizeObserver', class { constructor(resize) { this.resize = resize; this.targets = []; observers.push(this); } observe(target) { this.targets.push(target); } disconnect() { this.stopped = true; } });
  t.mock.method(HTMLElement.prototype, 'scrollIntoView', function (options) { scrolled.push([this.getAttribute('aria-labelledby'), options]); });
  const fake = backend(), navigation = { id: 'local', serial: 3, section: { name: 'settings', voice: 'tts' } };
  const first = await mount(h(VoiceSettings, { api: fake.api, disabled: false, navigation })); await settled();
  assert.deepEqual(scrolled, [['settings-voice-tts-title', { block: 'start' }]]);
  const follow = observers.find(item => item.targets.includes(first.container.firstElementChild));
  await act(async () => follow.resize());
  assert.deepEqual(scrolled.at(-1), ['settings-voice-tts-title', { block: 'start' }], 'a section above finishing its read does not push the landing down');
  const arrived = document.createElement('section'), before = scrolled.length;
  await act(async () => { first.container.prepend(arrived); await settled(); });
  assert.equal(scrolled.length, before + 1, 'a section that only appears later above still keeps the landing on top');
  assert.ok(follow.targets.includes(arrived), 'and its later growth is watched too');
  await dispatch(first.container, new Event('pointerdown', { bubbles: true }));
  assert.equal(follow.stopped, true, 'the person taking over the page ends the follow');
  await first.unmount();
  const settledCount = scrolled.length;
  const again = await mount(h(VoiceSettings, { api: fake.api, disabled: false, navigation })); t.after(again.unmount); await settled();
  assert.equal(scrolled.length, settledCount, 'opening settings again later does not jump back');
  await again.rerender(h(VoiceSettings, { api: fake.api, disabled: false, navigation: { ...navigation, serial: 4, section: { name: 'settings', voice: 'stt' } } })); await settled();
  assert.deepEqual(scrolled.at(-1), ['settings-voice-stt-title', { block: 'start' }]);
});

test('arriving from a call lets go once the page is scrolled by anything other than its own aligning', async t => {
  const scrolled = [], observers = [];
  replaceGlobal(t, 'ResizeObserver', class { constructor(resize) { this.resize = resize; this.targets = []; observers.push(this); } observe(target) { this.targets.push(target); } disconnect() { this.stopped = true; } });
  t.mock.method(HTMLElement.prototype, 'scrollIntoView', function (options) { scrolled.push([this.getAttribute('aria-labelledby'), options]); });
  const fake = backend(), navigation = { id: 'local', serial: 5, section: { name: 'settings', voice: 'stt' } };
  const view = await mount(h(VoiceSettings, { api: fake.api, disabled: false, navigation })); t.after(view.unmount); await settled();
  assert.deepEqual(scrolled, [['settings-voice-stt-title', { block: 'start' }]]);
  const follow = observers.find(item => item.targets.includes(view.container.firstElementChild));
  await dispatch(view.container, new Event('scroll'));
  assert.equal(follow.stopped, undefined, 'the scroll its own aligning causes does not count');
  view.container.scrollTop = 240;
  await dispatch(view.container, new Event('scroll'));
  assert.equal(follow.stopped, true, 'the page scrolled by something else ends the follow');
  await act(async () => follow.resize());
  assert.equal(scrolled.length, 1);
});
