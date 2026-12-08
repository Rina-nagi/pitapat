import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { all, button, click, failOnConsoleErrors, load, mount, settled } from './dom-harness.mjs';
import LoginFlow from '../src/LoginFlow.js';
import { createLoginTransport } from '../src/loginTransport.js';

failOnConsoleErrors();
const workspaces = [{ id: 'desk', displayName: 'Desk', windows: ['main'] }];
const providers = [
  { id: 'claude', name: 'Claude', authTypes: ['oauth'], loggedIn: true, installed: true },
  { id: 'kimi-coding', name: 'Kimi', authTypes: ['oauth'], loggedIn: true },
];
const source = '.claude/settings.json';
const preview = {
  fingerprint: 'a'.repeat(64), sources: [{ path: source, status: 'ready' }],
  movable: [{ source, event: 'PreToolUse', matcher: 'Bash', command: 'guard.sh', timeout: null },
    { source, event: 'Stop', matcher: '', command: 'done.sh', timeout: 5 }],
  staying: [{ source, event: 'PostToolUseFailure', matcher: '', type: 'command', command: 'clock.sh', why: 'event' }],
  already: [], global: [{ path: '/work/claude-config/settings.json', counts: { SessionStart: 2 }, status: 'ready' }], plugins: [],
  after: { manifestChars: 10, limits: [] },
};
const moved = { moved: preview.movable, staying: preview.staying, already: [], manifest: '.agents/hooks.json', sources: preview.sources,
  backups: [{ of: source, path: '.mousecrew/hooks-backup/settings.json.20261202-1000', absolutePath: '/work/desk/.mousecrew/hooks-backup/settings.json.20261202-1000' }] };
const failure = (code, details) => Object.assign(new Error('backend text'), { code, details });

async function setup(t, { runner = 'claude', provider = 'kimi-coding', read = async () => preview, move = async () => moved } = {}) {
  const calls = [];
  const client = { deviceId: 'local', device: () => ({ id: 'local', kind: 'local', state: 'ready', capabilities: ['login'] }), revision: () => 0, subscribe: () => () => {}, connection: async () => ({}), bridge: {},
    async api(route, options = {}) {
      calls.push([options.method || 'GET', route, options.body]);
      if (route === '/api/window-open-options') return { workspaces: [{ workspace: 'desk' }] };
      if (route === '/api/login/providers') return { pi: { available: true }, providers };
      if (route.startsWith('/api/login/models?')) return { models: [{ id: 'k3', name: 'K3' }] };
      if (route === '/api/login/state') return { active: null, last: null, links: [] };
      if (route === '/api/workspaces/desk/hooks/claude') return read();
      if (route === '/api/workspaces/desk/hooks/claude/move') return move(options.body);
      if (route === '/api/login') return { loginId: 'one' };
      assert.fail(route);
    } };
  const transport = createLoginTransport(client, () => ({ close() {} }));
  const windows = { main: { displayName: 'Main', runner, launchReady: true, permissions: 'ask', workDir: '/work/desk' } };
  const flow = new LoginFlow({ client, transport, workspaces, workspaceId: 'desk', windowId: 'main', windows });
  const Dialog = load('LoginDialog.jsx');
  const view = await mount(React.createElement(Dialog, { flow, workspaces, windows, onClose: () => calls.push(['close']), onOpenFile: value => calls.push(['open', value]) }));
  t.after(view.unmount);
  await settled(async () => {
    await flow.opening.pending; await flow.next();
    flow.chooseConnection('account'); await flow.next();
    flow.chooseAccountProvider(provider); await flow.next();
  });
  await settled();
  const root = view.container;
  return { root, calls, flow, started: () => calls.filter(call => call[1] === '/api/login').length, reads: () => calls.filter(call => call[1] === '/api/workspaces/desk/hooks/claude').length };
}

test('leaving Claude with workspace hooks replaces the switch button with the notice; skipping switches as before', async t => {
  const h = await setup(t);
  assert.equal(h.flow.state.step, 3);
  assert.match(h.root.textContent, /这个工作区有 Claude 自己挂的 3 条 Hook（在 \.claude\/settings\.json），换到 Kimi 以后它们不会跟着走/);
  assert.equal(button(h.root, '更换模型'), undefined);
  await click(button(h.root, '不搬，照样换')); await settled();
  assert.equal(h.started(), 1);
});

test('move first: preview, move with the preview fingerprint, then continue the original switch', async t => {
  const h = await setup(t);
  await click(button(h.root, '搬进 App，再换')); await settled();
  assert.match(h.root.textContent, /要搬 2 条，1 条搬不过去，2 条全局的不动/);
  await click(all(h.root, 'button').find(node => node.textContent.startsWith('看明细'))); await settled();
  assert.match(h.root.textContent, /guard\.sh.*管 Bash/);
  await click(button(h.root, '搬')); await settled();
  assert.deepEqual(h.calls.find(call => call[0] === 'POST'), ['POST', '/api/workspaces/desk/hooks/claude/move', { fingerprint: preview.fingerprint }]);
  assert.match(h.root.textContent, /搬完了 · 工作区 Desk/);
  assert.match(h.root.textContent, /clock\.sh.*App 只接五个时机，这个不在里面/);
  assert.match(h.root.textContent, /\/work\/desk\/\.mousecrew\/hooks-backup\/settings\.json\.20261202-1000/);
  assert.equal(h.started(), 0);
  await click(button(h.root, '好，接着换成 Kimi')); await settled();
  assert.equal(h.started(), 1);
  assert.doesNotMatch(h.root.textContent, /不搬，照样换|搬完了/);
});

test('busy Claude windows are named in the move dialog, keep the preview and allow retry without switching', async t => {
  let busy = true;
  const h = await setup(t, { move: async () => {
    if (busy) throw failure('windows_busy', { windows: [{ id: 'a', displayName: '主窗' }, { id: 'b', displayName: '副窗' }] });
    return moved;
  } });
  await click(button(h.root, '搬进 App，再换')); await settled();
  await click(button(h.root, '搬')); await settled();
  assert.match(h.root.textContent, /有 Claude 窗口正在干活（主窗、副窗），等它们停下再搬。/);
  assert.equal(h.started(), 0);
  assert.equal(button(h.root, '搬').disabled, false);
  assert.equal(h.reads(), 1);
  busy = false;
  await click(button(h.root, '搬')); await settled();
  assert.match(h.root.textContent, /搬完了 · 工作区 Desk/);
});

test('the removed-from and stays-in sentences each name only the files their own hooks come from', async t => {
  const local = '.claude/settings.local.json';
  const split = { ...preview, sources: [...preview.sources, { path: local, status: 'ready' }], movable: [{ ...preview.movable[0], source: local }] };
  const h = await setup(t, { read: async () => split, move: async () => ({ ...moved, moved: split.movable, sources: split.sources }) });
  assert.match(h.root.textContent, /2 条 Hook（在 \.claude\/settings\.local\.json、\.claude\/settings\.json）/);
  await click(button(h.root, '搬进 App，再换')); await settled();
  assert.match(h.root.textContent, /这 1 条从 \.claude\/settings\.local\.json 里删掉/);
  await click(button(h.root, '搬')); await settled();
  assert.match(h.root.textContent, /1 条，留在 \.claude\/settings\.json 里/);
});

test('a failed move stays on the preview and never switches; a stale preview is read again', async t => {
  const errors = [failure('changed_since_preview'), failure('restore_failed', { backups: [{ of: source, path: '.mousecrew/hooks-backup/settings.json.x', absolutePath: '/work/desk/.mousecrew/hooks-backup/settings.json.x' }] })];
  const h = await setup(t, { move: async () => { throw errors.shift(); } });
  await click(button(h.root, '搬进 App，再换')); await settled();
  await click(button(h.root, '搬')); await settled();
  assert.match(h.root.textContent, /文件刚被改过，已经重新读了一遍，看一眼再搬/);
  assert.equal(h.reads(), 2);
  await click(button(h.root, '搬')); await settled();
  assert.match(h.root.textContent, /没搬成，恢复也失败了。原文件的备份在：\/work\/desk\/\.mousecrew\/hooks-backup\/settings\.json\.x/);
  assert.equal(h.started(), 0);
});

for (const [name, options, reads] of [
  ['Claude to Claude', { provider: 'claude' }, 0],
  ['no Claude hooks', { read: async () => ({ ...preview, movable: [], staying: [] }) }, 1],
  ['preview read failure', { read: async () => { throw new Error('offline'); } }, 1],
]) test(`no notice and the switch button stays usable: ${name}`, async t => {
  const h = await setup(t, options);
  assert.equal(h.reads(), reads);
  assert.doesNotMatch(h.root.textContent, /不搬，照样换/);
  assert.equal(button(h.root, '更换模型').disabled, false);
});

test('Escape while the move is in flight keeps the dialog, so the receipt still shows when the move lands', async t => {
  let land;
  const h = await setup(t, { move: () => new Promise(resolve => { land = resolve; }) });
  await click(button(h.root, '搬进 App，再换')); await settled();
  await click(button(h.root, '搬'));
  const dialog = h.root.querySelector('.login-hook-dialog');
  await settled(() => { dialog.dispatchEvent(new Event('cancel', { cancelable: true })); });
  assert.ok(h.root.querySelector('.login-hook-dialog'));
  await settled(() => land(moved));
  assert.match(h.root.textContent, /搬完了 · 工作区 Desk/);
  assert.equal(h.started(), 0);
});

test('the workspace leaving the roster while the move dialog is open closes it and shows the login flow\'s own target-gone message', async t => {
  const h = await setup(t);
  await click(button(h.root, '搬进 App，再换')); await settled();
  await settled(() => h.flow.setWorkspaces([]));
  assert.equal(h.root.querySelector('.login-hook-dialog'), null);
  assert.match(h.root.textContent, /这个窗口已移走，请重新选择/);
  await settled(async () => {
    h.flow.setWorkspaces(workspaces); h.flow.chooseWorkspace('desk'); h.flow.chooseWindow('main');
    await h.flow.next(); h.flow.chooseConnection('account'); await h.flow.next(); h.flow.chooseAccountProvider('kimi-coding'); await h.flow.next();
  });
  assert.equal(h.flow.state.step, 3);
  assert.ok(button(h.root, '搬进 App，再换'));
  assert.equal(h.root.querySelector('.login-hook-dialog'), null);
});

test('a stale preview whose reread fails keeps the move error next to the retry, asks to look only once a new preview is read, and never switches', async t => {
  let reads = 0;
  const h = await setup(t, { read: async () => { if (++reads === 2) throw new Error('offline'); return preview; }, move: async () => { throw failure('changed_since_preview'); } });
  await click(button(h.root, '搬进 App，再换')); await settled();
  await click(button(h.root, '搬')); await settled();
  assert.equal(h.reads(), 2);
  assert.match(h.root.textContent, /Hook 读不了，请检查连接后重试/);
  assert.match(h.root.textContent, /文件刚被改过。/);
  assert.doesNotMatch(h.root.textContent, /已经重新读了一遍/);
  await click(button(h.root, '重试')); await settled();
  assert.equal(h.reads(), 3);
  assert.match(h.root.textContent, /文件刚被改过，已经重新读了一遍，看一眼再搬/);
  assert.equal(h.started(), 0);
});

test('opening a backup or the manifest from the receipt first closes the login the way 关闭 does, then opens the file', async t => {
  for (const [label, path] of [['打开', '.mousecrew/hooks-backup/settings.json.20261202-1000'], ['打开清单', '.agents/hooks.json']]) {
    const h = await setup(t);
    await click(button(h.root, '搬进 App，再换')); await settled();
    await click(button(h.root, '搬')); await settled();
    await click(button(h.root, label)); await settled();
    assert.deepEqual(h.calls.slice(-2), [['close'], ['open', { deviceId: 'local', location: 'workspace:desk', path }]]);
    assert.equal(h.started(), 0);
  }
});
