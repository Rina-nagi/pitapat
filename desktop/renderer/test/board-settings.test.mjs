import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { flush, load, mounted, nodes, plain, text } from './board-test-harness.mjs';

const WORKSPACES = [
  { id: 'architect', displayName: 'Architect', windows: ['main'], lockedMouse: false },
  { id: 'locked', displayName: '锁定工作区', windows: ['locked-main'], lockedMouse: true },
];
const AGENTS = {
  main: { displayName: '主窗' },
  'locked-main': { displayName: '<img onerror=alert(1)>' },
};
const SIDE_STATES = [{ workspace: 'architect', awake: 1, limit: 3 }];
const failed = (message, status = 500, code) => Object.assign(new Error(message), { status, code });
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

function mountedLimit(props) {
  const parent = mounted('WorkspaceSettingsDialog.jsx', { workspace: WORKSPACES[0], client: { api: props.api }, onSave() {}, onClose() {} });
  const childProps = () => parent.node(n => n.type?.name === 'WorkspaceSideLimit').props;
  const child = mounted('WorkspaceSideLimit.jsx', { ...childProps(), client: { api: props.api }, sideWindowWorkspaces: props.sideWindowWorkspaces, refreshSideWindows: props.refreshSideWindows });
  let snapshot = props.sideWindowWorkspaces;
  const render = next => { if (next && Object.hasOwn(next, 'sideWindowWorkspaces')) snapshot = next.sideWindowWorkspaces; return child.render({ ...childProps(), sideWindowWorkspaces: snapshot, refreshSideWindows: props.refreshSideWindows, ...next }); };
  return { render, node: predicate => nodes(render()).find(predicate), all: type => nodes(render()).filter(n => n.type === type), close() { child.close(); parent.close(); } };
}

const { mainAgentProblemText, mainAgentHint, windowName } = load('board/board-main-agent.js', '*');

test('全局设置只显示本机后台就绪时的版本，不把远端或离线旧值当App版本', t => {
  const version = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version;
  const requests = [];
  const h = mounted('GlobalSettingsPage.jsx', {
    api: route => { requests.push(route); throw new Error('不得另读版本'); },
    workspaces: [], agents: {}, disabled: true,
    crew: { profile: { name: '测试用户' } },
  });
  t.after(h.close);
  const local = { id: 'local', kind: 'local', state: 'ready', version };
  const remote = { id: 'remote', kind: 'ssh', state: 'ready', version: '99.0.0' };
  for (const devices of [undefined, [remote], [{ ...local, state: 'connecting' }], [{ ...local, version: null }], [remote, local], [{ ...local, state: 'backend_down' }]]) {
    const labels = nodes(h.render({ devices })).filter(node => node.type === 'p' && text(node).startsWith('版本 '));
    const ready = devices?.some(device => device.kind === 'local' && device.state === 'ready' && device.version);
    assert.equal(labels.length, ready ? 1 : 0);
    if (ready) {
      assert.equal(text(labels[0]), `版本 ${version}`);
      assert.equal(labels[0].props.className, 'settings-note');
    }
  }
  assert.deepEqual(requests, []);
});

test('主 Agent 五种 problem 各有互不相同的人话，锁定工作区另说清开不了副窗', () => {
  const problems = ['missing', 'invalid', 'unknown_workspace', 'no_window', 'ambiguous'];
  const copies = problems.map(mainAgentProblemText);
  assert.equal(new Set(copies).size, problems.length);
  for (const copy of copies) assert.ok(copy && !copy.includes('出错了'));
  assert.match(mainAgentProblemText('locked_workspace'), /锁定工作区/);
  assert.match(mainAgentProblemText('locked_workspace'), /开不了副窗/);
  const hint = mainAgentHint({
    mainAgent: { workspace: 'locked', window: 'locked-main', problem: null },
    workspaces: WORKSPACES,
    agents: AGENTS,
    threadName: '<img onerror=thread>',
  });
  assert.equal(hint.locked, true);
  assert.match(hint.text, /锁定工作区/);
  assert.match(hint.text, /<img onerror=alert\(1\)>/);
  assert.match(hint.sideName, /<img onerror=thread>/);
});

test('设置页读当前值，列出不设与锁定工作区；PUT 成功按回包落值，失败按后台现值回退并显示原话', async t => {
  let current = { workspace: 'architect', window: 'main', problem: null };
  const requests = [];
  const api = async (route, options = {}) => {
    requests.push([route, options]);
    if (route === '/api/main-agent' && !options.method) return current;
    if (route === '/api/main-agent' && options.method === 'PUT') {
      if (options.body.workspace === null) throw failed('不能清掉主 Agent');
      current = { workspace: options.body.workspace, window: 'locked-main', problem: null };
      return current;
    }
    throw new Error(`unexpected ${route}`);
  };
  const h = mounted('MainAgentSettings.jsx', {
    api, workspaces: WORKSPACES, agents: AGENTS, problemText: mainAgentProblemText, windowName,
  });
  t.after(h.close);
  h.render(); await flush(); h.render();
  let select = h.node(node => node.type === 'select' && node.props['aria-label'] === '主 Agent 工作区');
  assert.equal(select.props.value, 'architect');
  assert.deepEqual(plain(nodes(select).filter(node => node.type === 'option').map(node => node.props.value)), ['', 'architect', 'locked']);
  await select.props.onChange({ target: { value: 'locked' } });
  h.render();
  assert.deepEqual(plain(requests.find(([, options]) => options.method === 'PUT')[1].body), { workspace: 'locked' });
  assert.match(text(h.render()), /锁定工作区开不了副窗/);
  select = h.node(node => node.type === 'select' && node.props['aria-label'] === '主 Agent 工作区');
  await select.props.onChange({ target: { value: '' } });
  await flush(); h.render();
  select = h.node(node => node.type === 'select' && node.props['aria-label'] === '主 Agent 工作区');
  assert.equal(select.props.value, 'locked', '失败后重新 GET，以后台现值为准');
  assert.match(text(h.render()), /不能清掉主 Agent/);
  const html = renderToStaticMarkup(h.render());
  assert.ok(html.includes('&lt;img onerror=alert(1)&gt;'));
  assert.ok(!html.includes('<img onerror=alert(1)>'));
});

test('主 Agent 写失败后补读也失败，保留最后的工作区和写入错误且可再试', async t => {
  let reads = 0, writes = 0;
  const api = async (_route, options) => {
    if (options?.method === 'PUT') { writes++; throw failed('写入被拒绝'); }
    if (++reads > 1) throw failed('补读也失败');
    return { workspace: 'architect', window: 'main', problem: null };
  };
  const h = mounted('MainAgentSettings.jsx', { api, workspaces: WORKSPACES, agents: AGENTS, problemText: mainAgentProblemText, windowName });
  t.after(h.close); h.render(); await flush();
  const select = () => h.node(node => node.type === 'select' && node.props['aria-label'] === '主 Agent 工作区');
  await select().props.onChange({ target: { value: 'locked' } });
  assert.equal(select().props.value, 'architect'); assert.equal(select().props.disabled, false);
  assert.match(text(h.render()), /写入被拒绝/);
  assert.deepEqual([writes, reads], [1, 2]);
});

test('主 Agent 写入胜过写入前及写入中的旧 GET，多个读取只采用最后签发的一次', async t => {
  const reads = [];
  const write = deferred();
  let poll;
  const api = (route, options = {}) => {
    if (route === '/api/main-agent' && !options.method) {
      const read = deferred();
      reads.push(read);
      return read.promise;
    }
    if (route === '/api/main-agent' && options.method === 'PUT') return write.promise;
    throw new Error(`unexpected ${route}`);
  };
  const h = mounted('MainAgentSettings.jsx', {
    api, workspaces: WORKSPACES, agents: AGENTS, problemText: mainAgentProblemText, windowName,
  }, 'default', {
    setInterval(fn) { poll = fn; return 1; },
    clearInterval() {},
  });
  t.after(h.close);
  h.render(); await flush();
  assert.equal(reads.length, 1);
  let select = h.node(node => node.type === 'select' && node.props['aria-label'] === '主 Agent 工作区');
  const pendingWrite = select.props.onChange({ target: { value: 'locked' } });
  poll();
  assert.equal(reads.length, 2);
  write.resolve({ workspace: 'locked', window: 'locked-main', problem: null });
  await pendingWrite; h.render();
  assert.equal(h.node(node => node.type === 'select' && node.props['aria-label'] === '主 Agent 工作区').props.value, 'locked');
  reads[0].resolve({ workspace: 'architect', window: 'main', problem: null });
  reads[1].resolve({ workspace: 'architect', window: 'main', problem: null });
  await flush(); h.render();
  assert.equal(h.node(node => node.type === 'select' && node.props['aria-label'] === '主 Agent 工作区').props.value, 'locked', '写入前和写入中签发的旧 GET 都不能盖掉 PUT 回包');

  poll();
  poll();
  assert.equal(reads.length, 4);
  reads[3].resolve({ workspace: 'architect', window: 'main', problem: null });
  await flush(); h.render();
  assert.equal(h.node(node => node.type === 'select' && node.props['aria-label'] === '主 Agent 工作区').props.value, 'architect');
  reads[2].resolve({ workspace: 'locked', window: 'locked-main', problem: null });
  await flush(); h.render();
  assert.equal(h.node(node => node.type === 'select' && node.props['aria-label'] === '主 Agent 工作区').props.value, 'architect', '较早签发的读取晚到也不能回滚界面');
});

test('副窗上限不乐观改值，请求中锁整行，成功只按回包更新；0 时不能再减', async t => {
  let resolveWrite;
  const writes = [];
  const api = async (route, options = {}) => {
    if (route === '/api/main-agent') return { workspace: 'architect', window: 'main', problem: null };
    if (route === '/api/workspaces/architect/side-limit') {
      writes.push(options.body);
      return new Promise(resolve => { resolveWrite = resolve; });
    }
    throw new Error(`unexpected ${route}`);
  };
  let refreshes = 0;
  const h = mountedLimit({ api, sideWindowWorkspaces: SIDE_STATES, refreshSideWindows: async () => { refreshes++; } });
  t.after(h.close);
  h.render(); await flush(); h.render();
  const refreshBaseline = refreshes;
  assert.equal(refreshBaseline, 1, '打开弹窗只刷新一次');
  const plus = h.node(node => node.type === 'button' && node.props['aria-label'] === '增加 Architect 副窗上限');
  const pending = plus.props.onClick();
  h.render();
  assert.deepEqual(plain(writes), [{ limit: 4 }]);
  assert.match(text(h.render()), /当前 1 \/ 3/, '回包前不许先显示 4');
  for (const button of h.all('button').filter(node => /Architect 副窗上限/.test(node.props['aria-label'] || ''))) assert.equal(button.props.disabled, true);
  resolveWrite({ workspace: 'architect', awake: 1, limit: 4 });
  await pending; await flush(); h.render();
  assert.match(text(h.render()), /当前 1 \/ 4/);
  assert.equal(refreshes, refreshBaseline + 1);
  h.render({ sideWindowWorkspaces: [{ workspace: 'architect', awake: 1, limit: 3 }] });
  await flush(); h.render();
  assert.match(text(h.render()), /当前 1 \/ 4/, '写入前取得的旧共享快照不能盖掉 PUT 回包');
  h.render({ sideWindowWorkspaces: [{ workspace: 'architect', awake: 1, limit: 4 }] });
  await flush(); h.render();
  assert.match(text(h.render()), /当前 1 \/ 4/);

  const zero = mountedLimit({ api: async () => null, sideWindowWorkspaces: [{ workspace: 'architect', awake: 0, limit: 0 }], refreshSideWindows: async () => {} });
  t.after(zero.close);
  zero.render(); await flush(); zero.render();
  const minus = zero.node(node => node.type === 'button' && node.props['aria-label'] === '减少 Architect 副窗上限');
  assert.equal(minus.props.disabled, true);
});

test('设置页写失败保留服务端数字并显示原话；只有无正文的 404 说后台太旧', async t => {
  const errors = [failed('保存失败原话', 500), failed('HTTP 404', 404), failed('workspace not found', 404)];
  let attempt = 0, refreshes = 0;
  const api = async (route, options = {}) => {
    if (route === '/api/main-agent') return { workspace: 'architect', window: 'main', problem: null };
    if (route === '/api/workspaces/architect/side-limit' && options.method === 'PUT') throw errors[attempt++];
    throw new Error(`unexpected ${route}`);
  };
  const h = mountedLimit({ api, sideWindowWorkspaces: SIDE_STATES, refreshSideWindows: async () => { refreshes++; } });
  t.after(h.close);
  h.render(); await flush(); h.render();
  const refreshBaseline = refreshes;
  for (const expected of ['保存失败原话', '这台后台太旧，没有这项', 'workspace not found']) {
    const plus = h.node(node => node.type === 'button' && node.props['aria-label'] === '增加 Architect 副窗上限');
    await plus.props.onClick(); await flush(); h.render();
    assert.match(text(h.render()), new RegExp(expected));
    assert.match(text(h.render()), /当前 1 \/ 3/);
  }
  assert.equal(refreshes, refreshBaseline + 3, '失败也重读同一份副窗真源');
});

for (const [snapshot, expected] of [[null, '副窗上限读不到。'], [[], '这个工作区不开副窗']]) test(`副窗不可编辑态：${expected}`, async t => {
  const h = mountedLimit({ api: async () => { throw Error('不得调用'); }, sideWindowWorkspaces: snapshot, refreshSideWindows() {} }); t.after(h.close);
  h.render(); await flush(); assert.ok(text(h.render()).includes(expected)); assert.equal(h.all('button').length, 0);
});

test('旧看板只说项目发现，不读取副窗也不安排定时刷新', async t => {
  let refreshes = 0, timers = 0;
  const h = mounted('board/BoardSettings.jsx', { refreshSideWindows: () => refreshes++ }, 'default', { setInterval() { timers++; } }); t.after(h.close);
  h.render(); await flush(); h.render(); assert.equal(refreshes, 0); assert.equal(timers, 0); assert.doesNotMatch(text(h.render()), /副窗/); assert.match(text(h.render()), /项目发现/);
});
