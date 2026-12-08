import test from 'node:test';
import { localClient } from './device-fixture.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { controlChildren } from './control-fixture.mjs';
import { applyAgentEvent } from '../src/messages.js';
import { themeEnvironment } from './theme-environment.mjs';
const require = createRequire(import.meta.url);
const { build } = require('esbuild');
const compiled = (await build({
  entryPoints: [fileURLToPath(new URL('../src/main.jsx', import.meta.url))],
  bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'],
  loader: { '.md': 'text' }, plugins: [{ name: 'capture-app', setup(builder) {
    builder.onResolve({ filter: /^react-dom\/client$/ }, () => ({ path: 'root', namespace: 'capture' }));
    builder.onResolve({ filter: /^\.\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'capture' }));
    builder.onResolve({ filter: /\.css$/ }, () => ({ path: 'style', namespace: 'capture' }));
    builder.onLoad({ filter: /.*/, namespace: 'capture' }, args => ({ loader: 'js', contents: args.path === 'root'
      ? 'export const createRoot = () => ({ render(value) { globalThis.appElement = value; } });'
      : args.path === 'crew' ? 'export default function useCrew() { return globalThis.crew; }' : '' }));
  } }],
})).outputFiles[0].text;
const nodes = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...React.Children.toArray(controlChildren(tree)).flatMap(nodes)];
const text = node => typeof node === 'string' ? node : node?.props?.['aria-hidden'] === 'true' ? '' : React.Children.toArray(node?.props?.children).map(text).join('');
function harness() {
  const states = new Map(), timers = new Map(), calls = [];
  let slots, cursor, effects, executeEffects = false;
  function memo(create, deps) {
    const at = cursor++, prior = slots[at];
    if (!prior || !deps || deps.length !== prior.deps?.length || deps.some((value, i) => !Object.is(value, prior.deps[i]))) {
      slots[at] = { deps, value: create() };
    }
    return slots[at].value;
  }
  const hooks = { ...React, useSyncExternalStore: (_subscribe, read) => read(),
    useMemo: memo,
    useCallback: (fn, deps) => memo(() => fn, deps),
    useContext: () => true,
    useState(initial) { const state = slots, at = cursor++; if (!(at in state)) state[at] = typeof initial === 'function' ? initial() : initial === 'dashboard' ? 'conversation' : initial?.view === 'dashboard' ? { ...initial, view: 'conversation' } : initial; return [state[at], value => { state[at] = typeof value === 'function' ? value(state[at]) : value; }]; },
    useRef(initial) { const at = cursor++; return slots[at] ||= { current: initial }; },
    useMemo(compute, deps) { const at = cursor++, previous = slots[at]; if (!previous || !deps || deps.some((value, i) => !Object.is(value, previous.deps[i]))) slots[at] = { deps, value: compute() }; return slots[at].value; },
    useEffect(fn, deps) { const at = cursor++; if (executeEffects && (!deps || !slots[at] || deps.some((value, i) => value !== slots[at].deps[i]))) { slots[at]?.cleanup?.(); effects.push(() => { slots[at] = { deps, cleanup: fn() }; }); } },
  };
  hooks.useLayoutEffect = hooks.useEffect;
  const crew = {
    agents: { companion: { id: 'companion', displayName: '测试鼠', transport: 'local', runner: 'claude', permissions: 'ask', localMcp: true, kimiCu: false, launchReady: true, compactKind: 'companion', lifetick: true, wakeMessage: '看看花' } },
    rooms: { companion: { messages: [], state: 'idle' } }, avatars: {}, quotas: {}, group: [], orders: [], workspaces: [],
    sessions: { companion: { current: 'supplier-one', currentLocalSessionId: 'local-one', nextCursor: null, sessions: [{ sessionId: 'supplier-one', localSessionId: 'local-one', title: '旧会话', runner: 'claude', lastActiveAt: 1 }] } },
    transport: 'ready', notice: '', setNotice() {}, loadSessions() {}, changeSession: async (...args) => { calls.push(args); return true; },
  };
  const context = { ...themeEnvironment, module: { exports: {} }, exports: {}, AbortController, crew,
    document: { getElementById: () => ({}) }, window: { innerWidth: 1400, matchMedia: query => ({ matches: 1400 < Number(/(\d+)px/.exec(query)[1]), addEventListener() {}, removeEventListener() {} }) },
    require: name => name === 'react' ? hooks : require(name),
    setTimeout(fn, ms) { const key = {}; timers.set(key, { fn, ms }); return key; }, clearTimeout(key) { timers.delete(key); },
  };
  vm.runInNewContext(compiled, context);
  const client = { ...localClient({ installKimiCu() {} }), api: async route => {
    assert.equal(route, '/api/agents/companion/sessions'); return crew.sessions.companion;
  } };
  const render = (Component = context.appElement.props.Component, props = { client }, runEffects = false) => {
    slots = states.get(Component) || []; states.set(Component, slots); cursor = 0; effects = []; executeEffects = runEffects;
    let tree = Component(props); if (tree?.type?.$$typeof === Symbol.for('react.memo')) tree = tree.type.type(tree.props); for (const effect of effects) effect(); return tree;
  };
  const history = async () => {
    const dialog = nodes(render()).find(node => node.props?.onSwitch);
    render(dialog.type, dialog.props, true);
    await new Promise(resolve => setImmediate(resolve));
    return render(dialog.type, dialog.props, true);
  };
  return { render, crew, calls, timers, history, button: label => nodes(render()).find(node => (node.type === 'button' || ['Button', 'IconButton'].includes(node.type?.name)) && (node.props['aria-label'] === label || text(node) === label)) };
}

test('real App binds settings fields, locks new-session actions during wash and hides thinking', async () => {
  const h = harness(); h.button('窗口设置').props.onClick();
  const settings = nodes(h.render()).find(node => node.props?.onReadKimiCu);
  assert.equal(settings.props.compactKind, 'companion'); assert.equal(settings.props.lifetick, true); assert.equal(settings.props.wakeMessage, '看看花');
  h.crew.rooms.companion.wash = { phase: 'start', text: '洗脸中…' };
  h.button('会话菜单').props.onClick();
  const buttons = nodes(h.render()).filter(node => (node.type === 'button' || ['Button', 'IconButton'].includes(node.type?.name)) && (text(node) === '新会话' || node.props['aria-label'] === '新会话'));
  assert.equal(buttons.length, 2); assert.ok(buttons.every(node => node.props.disabled));
  buttons[0].props.onClick(); assert.equal(h.calls.length, 0);
  assert.ok(!nodes(h.render()).some(node => node.props && 'activity' in node.props));
});

for (const phase of ['skipped', 'fallback', 'done', 'prewrite_failed', 'unknown']) test(`real App places ${phase} in the message sequence and binds current lock status`, () => {
  const h = harness(), send = event => { h.crew.rooms.companion = applyAgentEvent(h.crew.rooms.companion, event); };
  send({ type: 'wash', phase, locked: true, reason: 'forge_failed', text: '连接断开，结果不明。' });
  send({ type: 'reply', text: '后来的一条新消息' });
  const messages = () => nodes(h.render()).filter(node => node.props?.message);
  assert.equal(messages().length, 2);
  assert.equal(messages()[0].props.message.washResult.phase, phase);
  assert.equal(messages()[1].props.message.text, '后来的一条新消息');
  assert.ok(!nodes(h.render()).some(node => node.props?.wash));
  for (const locked of [true, false]) {
    h.crew.agents.companion.washLocked = locked;
    const message = messages()[0];
    assert.equal(message.props.washLocked, locked);
    const notice = h.render(message.type, message.props);
    const visible = text(h.render(notice.type, notice.props));
    assert.equal(visible.includes('窗口锁住了'), locked && ['skipped', 'prewrite_failed'].includes(phase));
  }
});

test('real App removes in-progress bottom notice on done and unlocks management actions', () => {
  const h = harness();
  h.crew.rooms.companion = applyAgentEvent(h.crew.rooms.companion, { type: 'wash', phase: 'start' });
  assert.equal(nodes(h.render()).find(node => node.props?.wash)?.props.wash.phase, 'start');
  assert.equal(h.button('新会话').props.disabled, true);
  h.crew.rooms.companion = applyAgentEvent(h.crew.rooms.companion, { type: 'wash', phase: 'done' });
  assert.ok(!nodes(h.render()).some(node => node.props?.wash));
  assert.equal(h.button('新会话').props.disabled, false);
});

test('real history selection passes the local ID rather than the provider ID', async () => {
  const h = harness(); h.button('会话菜单').props.onClick(); h.button('会话记录').props.onClick();
  const item = nodes(await h.history()).find(node => text(node) === '切换');
  await item.props.onClick(); assert.deepEqual(h.calls, [['companion', 'local-one']]);
});

test('wash notice shows start/fallback, dismisses done after four seconds and resets on a new event', () => {
  const h = harness();
  h.crew.rooms.companion.wash = { phase: 'start', text: '洗脸中…' };
  const Component = nodes(h.render()).find(node => node.props && 'wash' in node.props).type;
  for (const phase of ['start', 'fallback']) {
    const wash = { phase, text: phase === 'start' ? '洗脸中…' : '洗脸没成功，开了个普通新会话：写太久了。' };
    h.render(Component, { wash }, true);
    const tree = h.render(Component, { wash }, true);
    assert.equal(tree.props.role, 'status'); assert.equal(text(tree), wash.text); assert.equal(h.timers.size, 0);
  }
  const wash = { phase: 'done', text: '洗脸完成', at: Date.now() };
  h.render(Component, { wash }, true); assert.equal(text(h.render(Component, { wash }, true)), '洗脸完成');
  assert.equal(h.timers.size, 1); const timer = [...h.timers.values()][0]; assert.ok(timer.ms > 3900 && timer.ms <= 4000); timer.fn();
  assert.equal(h.render(Component, { wash }, true), null);
  const start = { phase: 'start', text: '洗脸中…' };
  h.render(Component, { wash: start }, true); assert.equal(text(h.render(Component, { wash: start }, true)), '洗脸中…');
});

test('wash done is timed from when it happened, so coming back to a window does not show it again', () => {
  const h = harness();
  h.crew.rooms.companion.wash = { phase: 'start', text: '洗脸中…' };
  const Component = nodes(h.render()).find(node => node.props && 'wash' in node.props).type;
  const stale = { phase: 'done', text: '自动洗脸完成', at: Date.now() - 5000 };
  h.render(Component, { wash: stale }, true);
  assert.equal(h.render(Component, { wash: stale }, true), null); assert.equal(h.timers.size, 0);
  const recent = { phase: 'done', text: '自动洗脸完成', at: Date.now() - 1000 };
  h.render(Component, { wash: recent }, true); assert.equal(text(h.render(Component, { wash: recent }, true)), '自动洗脸完成');
  assert.equal(h.timers.size, 1); const { ms } = [...h.timers.values()][0]; assert.ok(ms > 2900 && ms <= 3000, `left ${ms}`);
  const otherStale = { phase: 'done', text: '洗脸完成', at: Date.now() - 60000 };
  h.render(Component, { wash: otherStale }, true);
  assert.equal(h.render(Component, { wash: otherStale }, true), null); assert.equal(h.timers.size, 0);
  const failed = { phase: 'fallback', text: '洗脸没成功，开了个普通新会话：写太久了。', at: Date.now() - 60000 };
  h.render(Component, { wash: failed }, true); assert.equal(text(h.render(Component, { wash: failed }, true)), failed.text);
});


test('history identity follows local IDs and missing IDs cannot open a new session by accident', async () => {
  const h = harness();
  h.crew.sessions.companion.sessions.push({ sessionId: 'supplier-one', localSessionId: 'local-two', runner: 'claude', title: '另一段', lastActiveAt: 2 });
  h.crew.sessions.companion.sessions.push({ sessionId: 'legacy', runner: 'claude', title: '缺编号', lastActiveAt: 3 });
  h.button('会话菜单').props.onClick(); h.button('会话记录').props.onClick();
  const list = nodes(await h.history()).find(node => node.props.className === 'session-history-list');
  const items = [];
  React.Children.forEach(list.props.children, item => {
    if (item?.props?.className === 'session-history-row') items.push(item);
  });
  assert.equal(items[0].props['aria-current'], 'true');
  assert.equal(items[1].props['aria-current'], undefined);
  assert.deepEqual(items.slice(0, 2).map(item => item.key), ['local-one', 'local-two']);
  const legacySwitch = nodes(items[2]).find(node => text(node) === '切换');
  assert.equal(legacySwitch.props.disabled, true);
  await legacySwitch.props.onClick(); assert.equal(h.calls.length, 0);
});


test('footer has one plus icon wired to the new-session dialog, with the original disable conditions and unchanged top action', async () => {
  const h = harness();
  const actions = () => nodes(h.render()).find(node => node.props?.className === 'session-actions');
  const buttons = nodes(actions()).filter(node => node.type === 'button' || ['Button', 'IconButton'].includes(node.type?.name));
  assert.equal(buttons.length, 1);
  assert.equal(text(buttons[0]), ''); assert.equal(buttons[0].props['aria-label'], '新会话');
  assert.ok(nodes(buttons[0]).some(node => node.props?.name === 'plus'));
  const dialog = () => nodes(h.render()).find(node => node.type?.name === 'AgentConfirmDialog');
  buttons[0].props.onClick(); assert.equal(dialog().props.action, 'new-session'); assert.deepEqual(h.calls, []);
  dialog().props.onClose(); assert.equal(dialog(), undefined); assert.deepEqual(h.calls, []);
  const handoff = ['companion', undefined, { ifUnheld: true }], made = () => h.calls.map(([id, localSessionId, how]) => [id, localSessionId, { ...how }]);
  buttons[0].props.onClick(); dialog().props.onConfirm(); assert.deepEqual(made(), [handoff]); assert.equal(dialog(), undefined);
  h.button('会话菜单').props.onClick(); nodes(h.render()).find(node => node.type === 'button' && text(node) === '新会话').props.onClick();
  assert.deepEqual(made(), [handoff]); dialog().props.onConfirm();
  assert.deepEqual(made(), [handoff, handoff]);
  h.crew.transport = 'reconnecting'; assert.ok(h.button('新会话').props.disabled);
  h.crew.transport = 'ready'; h.crew.rooms.companion.sessionPending = true;
  assert.ok(h.button('新会话').props.disabled);
  h.crew.rooms.companion.sessionPending = false; h.crew.agents = {};
  assert.ok(h.button('新会话').props.disabled);
});

test('new-session dialog offers 写交接再开 and 开空白会话 as cards that open at a click, says it saw the window unheld, and a held window keeps the single confirm', () => {
  const h = harness(), find = name => nodes(h.render()).find(node => node.type?.name === name);
  h.crew.agents.companion.capabilities = { resume: true };
  const open = () => { h.button('新会话').props.onClick(); const dialog = find('NewSessionChoiceDialog'); return h.render(dialog.type, dialog.props); };
  const cards = tree => nodes(tree).filter(node => node.props?.variant === 'card');
  const asked = () => h.calls.map(([id, localSessionId, how]) => [id, localSessionId, { ...how }]);
  let dialog = open();
  assert.deepEqual(cards(dialog).map(card => text(card).slice(0, 5)), ['写交接再开', '开空白会话']);
  assert.equal(dialog.props.initialFocusRef, cards(dialog)[0].props.ref);
  assert.equal(text(dialog.props.actions), '取消');
  cards(dialog)[1].props.onClick();
  assert.deepEqual(asked(), [['companion', undefined, { blank: true, ifUnheld: true }]]); assert.equal(find('NewSessionChoiceDialog'), undefined);
  dialog = open(); cards(dialog)[0].props.onClick();
  assert.deepEqual(asked()[1], ['companion', undefined, { blank: false, ifUnheld: true }]);
  dialog = open(); dialog.props.actions.props.onClick();
  assert.equal(h.calls.length, 2); assert.equal(find('NewSessionChoiceDialog'), undefined);
  h.crew.agents.companion.humanReviewHold = { reason: 'cybersecurity' };
  h.button('新会话').props.onClick();
  assert.equal(find('NewSessionChoiceDialog'), undefined); assert.equal(find('AgentConfirmDialog').props.action, 'new-session');
  find('AgentConfirmDialog').props.onConfirm(); assert.deepEqual(asked()[2], ['companion', undefined, {}]);
  delete h.crew.agents.companion.humanReviewHold; h.crew.agents.companion.capabilities = { resume: false };
  h.button('新会话').props.onClick();
  assert.equal(find('NewSessionChoiceDialog'), undefined); find('AgentConfirmDialog').props.onConfirm();
  assert.deepEqual(asked()[3], ['companion', undefined, { ifUnheld: true }]);
});

test('active compaction hides thinking until settled, including activity inside a turn', () => {
  for (const withTurn of [false, true]) {
    const h = harness(), thinking = () => nodes(h.render()).some(node => node.props?.activity);
    h.crew.rooms.companion = applyAgentEvent(h.crew.rooms.companion, { type: 'activity', phase: 'waiting_model' });
    if (withTurn) h.crew.rooms.companion = applyAgentEvent(h.crew.rooms.companion, { type: 'tool', phase: 'start', id: 'read', name: 'Read' });
    assert.equal(thinking(), true);
    h.crew.rooms.companion = applyAgentEvent(h.crew.rooms.companion, { type: 'compaction', phase: 'start' });
    assert.equal(thinking(), false);
    h.crew.rooms.companion.messages.find(message => message.compaction).compaction.phase = 'done';
    assert.equal(thinking(), true);
  }
});

test('actual App restores activity after compaction process exit without a stream disconnect', () => {
  const h = harness();
  const send = event => { h.crew.rooms.companion = applyAgentEvent(h.crew.rooms.companion, event); };
  const activity = () => nodes(h.render()).find(node => node.props?.activity);
  send({ type: 'state', state: 'busy' });
  send({ type: 'compaction', phase: 'start', reason: 'threshold' });
  assert.equal(activity(), undefined);
  send({ type: 'state', state: 'error' });
  for (const state of ['starting', 'idle', 'busy']) send({ type: 'state', state });
  send({ type: 'chunk', text: 'Recovered' });
  assert.equal(activity()?.props.activity.phase, 'streaming');
  assert.equal(h.crew.rooms.companion.messages[0].compaction.phase, 'unknown');
});


test('App passes automatic rules and current measurements to settings without deriving model rules', () => {
  const h = harness(), washRule = { modes: ['tokens', 'compactions'], fixedLimit: null, hintTokens: null };
  Object.assign(h.crew.agents.companion, { washRule, autoWash: { enabled: true, by: 'compactions', limit: 3 }, autoCompact: false, autoCompactAvailable: true });
  Object.assign(h.crew.rooms.companion, { context: { tokens: 123000 }, compactions: 2 });
  h.button('窗口设置').props.onClick();
  const panel = nodes(h.render()).find(node => node.props?.onReadKimiCu);
  assert.equal(panel.props.washRule, washRule); assert.equal(panel.props.autoCompactAvailable, true);
  assert.equal(panel.props.autoWash.limit, 3); assert.equal(panel.props.autoCompact, false);
  assert.equal(panel.props.context.tokens, 123000); assert.equal(panel.props.compactions, 2);
});
