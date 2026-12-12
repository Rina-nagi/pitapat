import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, all, button, click, dispatch, failOnConsoleErrors, load, mount, mountHook, replaceGlobal, settle, text } from './dom-harness.mjs';

failOnConsoleErrors();
const useMobileSearch = load('../mobile/useMobileSearch.js');
const useWindowFind = load('../mobile/useWindowFind.js');
const useMobileJump = load('../mobile/useMobileJump.js');
const useMobileNotifications = load('../mobile/useMobileNotifications.js');
const MobileSearch = load('../mobile/MobileSearch.jsx');
const { FindBar } = load('../mobile/MobileWindowFind.jsx', '*');
const outdatedDeviceDetail = load('../mobile/phoneApiVersion.js', 'outdatedDeviceDetail');

const at = minute => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();
const row = (id, minute) => ({ id, cursor: id, kind: 'window', windowId: 'one', role: 'assistant', ts: at(minute), snippet: `猫 ${id}`, marks: [] });
const page = (prefix, count, { from = 1000, ...extra } = {}) => ({ hits: Array.from({ length: count }, (_, index) => row(`${prefix}${index + 1}`, from - index)), more: false, total: count, indexing: false, ...extra });

function gate() {
  const pending = [];
  return { pending, api: (route, { signal } = {}) => new Promise((resolve, reject) => pending.push({ route, signal, resolve, reject })) };
}

function phone(ids) {
  const boxes = new Map(ids.map(id => [id, gate()]));
  const clients = new Map(ids.map(id => [id, { api: boxes.get(id).api, revision: () => 0 }]));
  const network = (state = {}) => ({ devices: ids.map(id => ({ id, name: id, state: state[id] ?? 'ready' })), clients });
  return { boxes, clients, network };
}

const asked = boxes => [...boxes.values()].reduce((sum, box) => sum + box.pending.length, 0);

test('切后台：每台被标掉线再标回来，搜到的和翻到的都还在、不重搜；设备增删才整个重搜', async t => {
  const home = phone(['home', 'mac']);
  const hook = await mountHook(({ network }) => useMobileSearch({ retry() {} }, network), { network: home.network() });
  t.after(hook.unmount);
  await act(async () => { void hook.current.search.search('猫'); });
  home.boxes.get('home').pending[0].resolve(page('h', 20, { more: true, total: 30 }));
  home.boxes.get('mac').pending[0].resolve(page('m', 5, { from: 500 }));
  await settle();
  await act(async () => { void hook.current.search.more(); });
  home.boxes.get('home').pending[1].resolve(page('o', 10, { from: 900 }));
  await settle();
  assert.equal(hook.current.state.hits.length, 35);
  const before = asked(home.boxes);
  await hook.rerender({ network: home.network({ home: 'offline', mac: 'offline' }) });
  await hook.rerender({ network: home.network() });
  await settle();
  assert.equal(asked(home.boxes), before, '切后台回来不重搜');
  assert.equal(hook.current.state.query, '猫');
  assert.equal(hook.current.state.hits.length, 35, '翻到的页还在');
  const win = gate();
  home.clients.set('win', { api: win.api, revision: () => 0 });
  await hook.rerender({ network: { ...home.network(), devices: [...home.network().devices, { id: 'win', name: 'win', state: 'ready' }] } });
  await settle();
  assert.equal(asked(home.boxes), before + 2, '多了一台就每台重搜');
  assert.equal(win.pending.length, 1);
  assert.equal(hook.current.state.ready, false);
});

test('没搜到的那台连回来以后只补读那一台，别的不动', async t => {
  const home = phone(['home', 'mac']);
  const hook = await mountHook(({ network }) => useMobileSearch({ retry() {} }, network), { network: home.network({ mac: 'offline' }) });
  t.after(hook.unmount);
  await act(async () => { void hook.current.search.search('猫'); });
  home.boxes.get('home').pending[0].resolve(page('h', 3));
  await settle();
  assert.equal(hook.current.state.lanes.find(lane => lane.deviceId === 'mac').status, 'offline');
  await hook.rerender({ network: home.network() });
  await settle();
  assert.equal(home.boxes.get('home').pending.length, 1);
  assert.equal(home.boxes.get('mac').pending.length, 1);
  home.boxes.get('mac').pending[0].resolve(page('m', 2, { from: 500 }));
  await settle();
  assert.deepEqual(hook.current.state.lanes.map(lane => lane.status), ['ok', 'ok']);
  assert.equal(hook.current.state.hits.length, 5);
});

const searchProps = (state, extra = {}) => ({
  search: { search() {}, only() {}, more() {} }, state, memory: { current: { scope: '', expanded: false, tops: new Map() } },
  devices: [{ id: 'home', name: '家', state: 'ready' }], groups: [], homeCrew: { workspaces: [], agents: {}, sideWindows: [], avatars: {} }, states: {},
  groupName: '工单群', meetings: [], under: false, onCancel() {}, onRetry() {}, onOpenHit() { return null; }, onOpenWindow() {}, ...extra,
});
const searched = extra => ({ text: '猫', query: '猫', only: null, shown: 20, ready: true, reading: false, loadingMore: false, end: true, total: 0, hits: [], waiting: [], lanes: [], ...extra });

test('没搜到的设备一台一行：版本旧两种都说成版本旧，连不上的给重试，消息段写不含哪几台，不当成没结果', async t => {
  replaceGlobal(t, 'IntersectionObserver', class { observe() {} disconnect() {} });
  const retried = [];
  const devices = [{ id: 'home', name: '家', state: 'ready' }, { id: 'old', name: '旧机', state: 'offline', detail: outdatedDeviceDetail }, { id: 'bare', name: '没口子', state: 'ready' }, { id: 'away', name: '外出', state: 'offline' }];
  const lanes = [{ deviceId: 'home', name: '家', status: 'ok', indexing: true }, { deviceId: 'old', name: '旧机', status: 'offline' }, { deviceId: 'bare', name: '没口子', status: 'outdated' }, { deviceId: 'away', name: '外出', status: 'offline' }];
  const view = await mount(React.createElement(MobileSearch, searchProps(searched({ lanes }), { devices, onRetry: id => retried.push(id) })));
  t.after(view.unmount);
  const notes = all(view.container, '.mobile-search-note');
  const note = name => notes.find(node => text(node).startsWith(name));
  assert.match(text(note('旧机')), /更新以后才能搜/);
  assert.match(text(note('没口子')), /更新以后才能搜/);
  assert.equal(button(note('旧机'), '重试'), undefined);
  assert.match(text(note('外出')), /连不上/);
  await click(button(note('外出'), '重试'));
  assert.deepEqual(retried, ['away']);
  assert.match(text(note('家')), /可能不全/);
  assert.match(text(view.container), /不含旧机、没口子、外出/);
  assert.match(text(view.container), /家里没有/);
  assert.doesNotMatch(text(view.container), /都没有|说过的话里没有/);
});

test('一台都没搜成时消息段不说没有，只留每台为什么没搜到', async t => {
  replaceGlobal(t, 'IntersectionObserver', class { observe() {} disconnect() {} });
  const devices = [{ id: 'home', name: '家', state: 'offline' }, { id: 'mac', name: '书房', state: 'offline' }];
  const lanes = [{ deviceId: 'home', name: '家', status: 'offline' }, { deviceId: 'mac', name: '书房', status: 'failed' }];
  const view = await mount(React.createElement(MobileSearch, searchProps(searched({ lanes }), { devices })));
  t.after(view.unmount);
  assert.equal(all(view.container, '.mobile-search-note').length, 2);
  assert.doesNotMatch(text(view.container), /里没有/);
});

test('翻页要读的那台连不上（切后台、掉线）：不翻、已有的命中留着，说清在等哪台；连回来接着往后翻', async t => {
  const home = phone(['home', 'mac']);
  const hook = await mountHook(({ network }) => useMobileSearch({ retry() {} }, network), { network: home.network() });
  t.after(hook.unmount);
  await act(async () => { void hook.current.search.search('猫'); });
  home.boxes.get('home').pending[0].resolve(page('h', 20, { more: true, total: 45 }));
  home.boxes.get('mac').pending[0].resolve(page('m', 2, { from: 400 }));
  await settle();
  await act(async () => { void hook.current.search.more(); });
  home.boxes.get('home').pending[1].resolve(page('o', 20, { from: 900, more: true }));
  await settle();
  const kept = hook.current.state.hits.map(hit => hit.id);
  assert.equal(kept.length, 40);
  await hook.rerender({ network: home.network({ home: 'offline', mac: 'offline' }) });
  await act(async () => { void hook.current.search.more(); });
  await settle();
  assert.deepEqual(hook.current.state.hits.map(hit => hit.id), kept, '掉线时排队的翻页不擦掉已有的');
  assert.equal(home.boxes.get('home').pending.length, 2, '掉线时不发翻页');
  const view = await mount(React.createElement(MobileSearch, searchProps(hook.current.state, { devices: home.network({ home: 'offline' }).devices })));
  assert.match(text(view.container), /home连不上，后面的等它连上再加载/);
  await view.unmount();
  await hook.rerender({ network: home.network() });
  await settle();
  assert.equal(home.boxes.get('home').pending.length, 2, '连回来不从第一页重搜');
  await act(async () => { void hook.current.search.more(); });
  assert.match(home.boxes.get('home').pending[2].route, /before=o20/);
  home.boxes.get('home').pending[2].resolve(page('p', 20, { from: 800 }));
  await settle();
  assert.deepEqual(hook.current.state.hits.slice(0, 40).map(hit => hit.id), kept);
  assert.equal(hook.current.state.hits.length, 60);
});

test('总数不知道（null）：首页一条命中不判空、到底了不写数，点别台的群说清手机只能开家这台的', async t => {
  replaceGlobal(t, 'IntersectionObserver', class { observe() {} disconnect() {} });
  const remote = { ...row('g1', 10), kind: 'group', deviceId: 'mac' };
  const lanes = [{ deviceId: 'mac', name: 'mac', status: 'ok', hits: [remote] }];
  const view = await mount(React.createElement(MobileSearch, searchProps(searched({ total: null, hits: [remote], lanes }), { onOpenHit: () => 'remote-group' })));
  t.after(view.unmount);
  assert.match(text(view.container), /到底了/);
  assert.doesNotMatch(text(view.container), /共 \d+ 条|没有/);
  await click(all(view.container, '.mobile-search-hit')[0]);
  assert.match(text(view.container), /手机上只能打开家这台的群和会议/);
});

function findClient() {
  const box = gate();
  return { box, client: { key: (...parts) => parts.join(':'), device: () => ({ id: 'home', name: '家', state: 'ready' }), api: box.api, revision: () => 0 } };
}

async function mountFind(t, client, windowId) {
  const probe = { jumps: [] };
  function FindProbe({ windowId }) {
    probe.find = useWindowFind(client, windowId, hit => probe.jumps.push(hit));
    return React.createElement(FindBar, { find: probe.find });
  }
  const view = await mount(React.createElement(FindProbe, { windowId }));
  t.after(view.unmount);
  probe.view = view;
  probe.rerender = next => view.rerender(React.createElement(FindProbe, { windowId: next }));
  return probe;
}

test('对话里搜，总数不知道：写第 1 条不写共几条，不判成这扇窗里没有，列表能开', async t => {
  const { box, client } = findClient();
  const probe = await mountFind(t, client, 'one');
  await act(async () => { probe.find.show(); });
  await act(async () => { probe.find.type('猫'); });
  box.pending[0].resolve({ ...page('w', 1), total: null });
  await settle();
  assert.equal(probe.find.empty, false);
  assert.equal(probe.jumps.at(-1).id, 'w1', '搜到就跳到第一条');
  const unknown = { ...probe.find, state: { ...probe.find.state, total: null } };
  const bar = await mount(React.createElement(FindBar, { find: unknown }));
  t.after(bar.unmount);
  assert.match(text(bar.container), /第 1 条/);
  assert.doesNotMatch(text(bar.container), /共|这扇窗里没有/);
  await click(button(bar.container, '列表'));
  assert.equal(probe.find.listed, true);
});

test('对话里搜，这台连不上时按「更早的一条」不翻页、已搜到的那些留着；连回来再按接着翻', async t => {
  const { box, client } = findClient();
  let state = 'ready';
  client.device = () => ({ id: 'home', name: '家', state });
  const probe = await mountFind(t, client, 'one');
  await act(async () => { probe.find.show(); });
  await act(async () => { probe.find.type('猫'); });
  box.pending[0].resolve(page('w', 1, { more: true, total: 5 }));
  await settle();
  state = 'offline';
  await probe.rerender('one');
  assert.equal(probe.find.paused, true);
  await act(async () => { probe.find.older(); });
  await settle();
  assert.equal(box.pending.length, 1, '连不上时不发翻页');
  assert.deepEqual(probe.find.state.hits.map(hit => hit.id), ['w1']);
  assert.equal(probe.find.failed.length, 0);
  state = 'ready';
  await probe.rerender('one');
  await act(async () => { probe.find.older(); });
  assert.match(box.pending[1].route, /before=w1/);
});

test('对话里搜换成一个这扇窗里没有的词：不再算有当前那条（上一个词跳到的那条不留框）', async t => {
  const { box, client } = findClient();
  const probe = await mountFind(t, client, 'one');
  await act(async () => { probe.find.show(); });
  await act(async () => { probe.find.type('猫'); });
  box.pending[0].resolve(page('m', 2));
  await settle();
  assert.equal(probe.find.hasHit, true);
  await act(async () => { probe.find.type('哪里都没有'); });
  box.pending[1].resolve(page('n', 0));
  await settle();
  assert.equal(probe.find.hasHit, false);
  assert.match(text(probe.view.container), /这扇窗里没有/);
  assert.deepEqual(probe.jumps.map(hit => hit.id), ['m1']);
});

test('乱序·对话里搜：换了窗口、换了词时还在路上的旧回包整条不认，不跳、不计数', async t => {
  const { box, client } = findClient();
  const probe = await mountFind(t, client, 'one');
  await act(async () => { probe.find.show(); });
  await act(async () => { probe.find.type('旧'); });
  await probe.rerender('two');
  box.pending[0].resolve(page('old', 3));
  await settle();
  assert.equal(probe.find.open, false, '换了窗就收起');
  assert.equal(probe.find.state.hits.length, 0);
  assert.equal(probe.jumps.length, 0);
  await act(async () => { probe.find.show(); });
  await act(async () => { probe.find.type('甲'); });
  await act(async () => { probe.find.type('乙'); });
  box.pending[1].resolve(page('jia', 4));
  await settle();
  assert.equal(probe.jumps.length, 0, '换词以后旧词的回包不跳');
  box.pending[2].resolve(page('yi', 2));
  await settle();
  assert.deepEqual(probe.find.state.hits.map(hit => hit.id), ['yi1', 'yi2']);
  assert.match(text(probe.view.container), /共 2 条/);
  assert.deepEqual(probe.jumps.map(hit => hit.id), ['yi1']);
});

test('点结果：家这台的群和会议进群页和那间会议并带上那条；别台的不打开；连点两条只认后一条', async t => {
  const entered = [];
  function useJumpProbe() {
    const [here, setHere] = React.useState(null);
    return useMobileJump({ here, crewOf: () => ({ agentsReady: true, agents: { one: {} } }),
      enterWindow: (id, device) => { entered.push(`window:${device}:${id}`); setHere(`${device}|window:${id}`); },
      enterGroup: view => { entered.push(`group:${view}`); setHere(view === 'crew' ? 'home|group' : `home|${view}`); } });
  }
  const hook = await mountHook(useJumpProbe, {});
  t.after(hook.unmount);
  await act(async () => { hook.current.openHit({ ...row('g1', 1), kind: 'group', deviceId: 'home' }); });
  assert.equal(hook.current.jump.kind, 'group'); assert.equal(hook.current.jump.hit.id, 'g1');
  await act(async () => { hook.current.openHit({ ...row('r1', 1), kind: 'meeting', meetingId: 'room', deviceId: 'home' }); });
  assert.equal(hook.current.jump.kind, 'meeting'); assert.equal(hook.current.jump.hit.id, 'r1');
  let answer;
  await act(async () => { answer = hook.current.openHit({ ...row('x1', 1), kind: 'meeting', meetingId: 'room', deviceId: 'mac' }); });
  assert.equal(answer, 'remote-group');
  assert.deepEqual(entered, ['group:crew', 'group:meeting:room']);
  await act(async () => { hook.current.openHit({ ...row('a', 1), deviceId: 'home' }); hook.current.openHit({ ...row('b', 2), deviceId: 'home' }); });
  assert.equal(hook.current.jump.hit.id, 'b');
  assert.equal(hook.current.jump.archived, false);
  await act(async () => { hook.current.openHit({ ...row('c', 3), windowId: 'gone', deviceId: 'home' }); });
  assert.equal(hook.current.jump.archived, true, '名册里没有的窗口标已归档');
});

test('从搜索只读打开名册里没有的窗口不被「窗口不在了」踢回列表；不是从搜索打开的照旧踢回', async t => {
  const calls = [];
  const crew = { agents: { here: {} }, agentsReady: true, transport: 'ready' };
  const hook = await mountHook(useMobileNotifications, { homeCrew: crew, crew, selected: 'gone', archived: true, homeConnected: true,
    choose: id => calls.push(['choose', id]), navigate: target => calls.push(['navigate', target]), setNotice: notice => calls.push(['notice', notice]), api: async () => ({}) });
  t.after(hook.unmount);
  await settle();
  assert.deepEqual(calls, []);
  await hook.rerender({ archived: false });
  await settle();
  assert.deepEqual(calls, [['navigate', null], ['choose', null], ['notice', '那个窗口已经不在了，先回到小机列表']]);
});

test('从窗口退回搜索页：词、选的设备、滚到哪都还在，也不抢焦点弹键盘；换了词从头看', async t => {
  replaceGlobal(t, 'IntersectionObserver', class { observe() {} disconnect() {} });
  const hits = page('h', 20).hits.map(hit => ({ ...hit, deviceId: 'home' }));
  const state = searched({ only: 'home', total: 20, hits, lanes: [{ deviceId: 'home', name: '家', status: 'ok', hits }] });
  const memory = { current: { scope: '', expanded: false, tops: new Map() } };
  const first = await mount(React.createElement(MobileSearch, searchProps(state, { memory })));
  const scroller = first.container.querySelector('.mobile-search');
  scroller.scrollTop = 480;
  await dispatch(scroller, new Event('scroll'));
  await first.unmount();
  const back = await mount(React.createElement(MobileSearch, searchProps(state, { memory })));
  t.after(back.unmount);
  assert.equal(back.container.querySelector('.mobile-search').scrollTop, 480);
  assert.equal(back.container.querySelector('input').value, '猫');
  assert.notEqual(document.activeElement, back.container.querySelector('input'));
  const dog = { ...state, text: '狗', query: '狗' };
  await back.rerender(React.createElement(MobileSearch, searchProps(dog, { memory })));
  await back.unmount();
  const fresh = await mount(React.createElement(MobileSearch, searchProps(dog, { memory })));
  t.after(fresh.unmount);
  assert.equal(fresh.container.querySelector('.mobile-search').scrollTop, 0);
});
