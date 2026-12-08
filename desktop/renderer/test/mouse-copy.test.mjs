import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, all, button, click, dispatch, failOnConsoleErrors, load, mount, settled, submit, type } from './dom-harness.mjs';
import { clearSharedCandidateChannels } from '../src/mouseCopyStore.js';
import { createMouseCopyJobsStore } from '../src/mouseCopyJobs.js';

failOnConsoleErrors();
const h = React.createElement;

function encodeBase64(text) {
  return Buffer.from(text, 'utf8').toString('base64');
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeClient(deviceId, name, routes, extra = {}) {
  const calls = [];
  let rev = 1;
  return {
    deviceId,
    calls,
    device: () => ({ id: deviceId, name, kind: extra.kind || 'local', state: 'ready' }),
    revision: () => rev,
    bump: () => { rev += 1; },
    bridge: extra.bridge || {},
    async api(route, opts = {}) {
      calls.push({ route, opts });
      if (typeof routes === 'function') return routes(route, opts);
      const handler = routes[route];
      if (!handler) throw Object.assign(new Error(`unexpected route ${route}`), { status: 404 });
      return typeof handler === 'function' ? handler(route, opts) : handler;
    },
  };
}

async function render(t, file, props) {
  const Component = load(file);
  const mounted = await mount(h(Component, props));
  t.after(async () => {
    await mounted.unmount();
    clearSharedCandidateChannels();
    globalThis.localStorage?.clear?.();
  });
  await settled();
  await settled();
  return {
    root: mounted.container,
    text: () => mounted.container.textContent,
    button: label => button(mounted.container, label),
    async update(next) {
      props = { ...props, ...next };
      await mounted.rerender(h(Component, props));
      await settled();
    },
  };
}

test('加入设备成功触发 s6：成员关联成功与家 SSH 就绪各自关闭添加框并打开复制弹窗', async t => {
  const local = { id: 'local', name: '笔记本', kind: 'local', state: 'ready' };
  const main = { id: 'link-main', name: '主力机', kind: 'link', role: 'main', state: 'ready' };
  const opened = [];
  let closed = 0;
  const bridge = {
    getDeviceLink: async () => ({ ok: true, value: { address: null, operation: null } }),
    joinDeviceLink: async () => ({ ok: true, value: { mainName: '主力机', memberOffer: { message: '已连上' } } }),
  };
  const panel = await render(t, 'DeviceLinkPanel.jsx', {
    bridge,
    devices: [local],
    source: { devices: () => [local, main] },
    deviceClient: () => makeClient('link-main', '主力机', {}),
    onSelect() {},
    onLeave() {},
    onOpenCopy: req => opened.push(req),
    onClose: () => { closed += 1; },
  });
  await click(all(panel.root, 'button.device-add-choice').find(el => el.textContent.includes('把这台关联到主设备')));
  await settled();
  await type(panel.root.querySelector('#device-link-input'), 'valid-link-code');
  await submit(panel.root.querySelector('form'));
  await settled();
  assert.equal(closed, 0);
  assert.ok(panel.button('去私聊主 agent'));
  assert.equal(opened.length, 1);
  assert.equal(opened[0].trigger, 'joined');
  assert.equal(opened[0].peerName, '主力机');

  const sshOpened = [];
  let sshClosed = 0;
  const sshDevice = { id: 'ssh-1', name: '工位机', kind: 'ssh', state: 'connecting' };
  const sshSource = { add: async () => ({ id: 'ssh-1' }), retry() {} };
  const sshPanel = await render(t, 'DeviceLinkPanel.jsx', {
    bridge: {},
    devices: [local, sshDevice],
    source: sshSource,
    deviceClient: () => makeClient('ssh-1', '工位机', { '/api/roster': { workspaces: [], agents: {} } }),
    onSelect() {},
    onLeave() {},
    onOpenCopy: req => sshOpened.push(req),
    onClose: () => { sshClosed += 1; },
  });
  await click(all(sshPanel.root, 'button.device-add-choice').find(el => el.textContent.includes('SSH')));
  await settled();
  await type(sshPanel.root.querySelector('input[aria-label="设备地址"]'), 'lab-box');
  await submit(sshPanel.root.querySelector('form'));
  await settled();
  assert.equal(sshOpened.length, 0);
  await sshPanel.update({ devices: [local, { ...sshDevice, state: 'ready' }] });
  assert.equal(sshClosed, 1);
  assert.equal(sshOpened.length, 1);
  assert.equal(sshOpened[0].targetDeviceId, 'ssh-1');
  assert.equal(sshOpened[0].peerName, '工位机');
});

test('s6 双方向与 5 种 state：成员端锁定本机 device、默认不勾、clash 覆盖二次确认且初始焦点在取消', async t => {
  const posts = [];
  const client = makeClient('local', '笔记本', (route, opts) => {
    if (route === '/api/home-group') return { kind: 'mousecrew', device: 'laptop-01' };
    if (route === '/api/mouse-copy/candidates?device=laptop-01&direction=to_home') {
      return {
        candidates: [
          { mouse: 'm-new', displayName: '晨光', companion: true, state: 'new', clashes: [], reason: null },
          { mouse: 'm-clash', displayName: '工作助手', companion: false, state: 'clash', clashes: [{ workspaceId: 'ws-home-1', displayName: '工作助手' }], reason: null },
          { mouse: 'm-home', displayName: '已在家里', companion: false, state: 'home', clashes: [], reason: null },
          { mouse: 'm-blocked', displayName: '软链工作区', companion: false, state: 'blocked', clashes: [], reason: '工作区目录里有软链，暂时不能复制。' },
        ],
      };
    }
    if (route === '/api/mouse-copy/candidates?device=laptop-01&direction=to_member') {
      return {
        candidates: [
          { workspaceId: 'ws-there', mouse: 'm-there', displayName: '已在笔记本', companion: false, state: 'there', clashes: [], reason: null },
        ],
      };
    }
    if (route === '/api/mouse-copy' && opts.method === 'POST') {
      posts.push(opts.body);
      return { job: { id: 'job-1', direction: opts.body.direction, device: opts.body.device, mouse: opts.body.mouse, state: 'done', step: null, error: null } };
    }
    throw new Error(`unexpected ${route}`);
  });
  const jobsStore = createMouseCopyJobsStore({ client, pollMs: 50 });
  t.after(() => jobsStore.dispose());

  const main = { id: 'link-main', name: '主力机', kind: 'link', role: 'main', state: 'ready' };
  const other = { id: 'link-other', name: '别台', kind: 'link', role: 'member', state: 'ready' };
  const v = await render(t, 'MouseCopyDialog.jsx', {
    client,
    devices: [client.device(), main, other],
    deviceClient: () => client,
    jobsStore,
    jobs: [],
    request: { trigger: 'joined', peerName: '主力机' },
    onClose() {},
  });

  assert.match(v.text(), /笔记本 → 主力机/);
  assert.match(v.text(), /主力机 → 笔记本/);
  assert.match(v.text(), /仅复制人格设定、工作手册和技能，不包含项目代码/);
  assert.match(v.text(), /工作区目录里有软链，暂时不能复制。/);
  assert.equal(v.root.querySelector('#mouse-copy-peer'), null, '成员端不能选择其他设备');

  const copyBtn = v.button('复制');
  assert.equal(copyBtn.disabled, true, '默认 0 个勾着时复制按钮置灰');
  const checks = all(v.root, 'input[type="checkbox"]');
  assert.equal(checks.every(el => !el.checked), true);
  assert.equal(checks[2].disabled, true, 'home 状态不可勾');
  assert.equal(checks[3].disabled, true, 'blocked 状态不可勾');
  assert.equal(checks[4].disabled, true, 'there 状态不可勾');

  await click(checks[1]);
  await settled();
  const overwriteRadio = all(v.root, 'input[type="radio"]').find(el => el.value === 'overwrite');
  await click(overwriteRadio);
  await settled();
  await click(v.button('复制（1）'));
  await settled();

  const confirm = v.root.querySelector('dialog.ui-confirm-dialog');
  assert.ok(confirm, '覆盖前必须弹二次确认');
  assert.equal(document.activeElement, button(confirm, '取消'), '覆盖危险确认初始焦点在取消');
  await click(button(confirm, '取消'));
  await settled();
  assert.equal(posts.length, 0);

  await click(v.button('复制（1）'));
  await settled();
  await click(button(v.root.querySelector('dialog.ui-confirm-dialog'), '确认覆盖并复制'));
  await settled();
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0], { direction: 'to_home', device: 'laptop-01', mouse: 'm-clash', mode: 'overwrite', target: 'ws-home-1' });

  await click(checks[0]);
  await settled();
  await click(v.button('复制（1）'));
  await settled();
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[1], { direction: 'to_home', device: 'laptop-01', mouse: 'm-new', mode: 'new', target: null });
});

test('pending 202 不当空列表；pending 时点暂不复制再从设置打开不报错、不重复发并发请求', async t => {
  const firstGate = deferred();
  let toHomeCalls = 0;
  let mode = 'pending';
  const client = makeClient('local', '笔记本', route => {
    if (route === '/api/home-group') return { kind: 'mousecrew', device: 'laptop-01' };
    if (route === '/api/mouse-copy/candidates?device=laptop-01&direction=to_home') {
      toHomeCalls += 1;
      if (toHomeCalls === 1) return firstGate.promise;
      if (mode === 'pending') return { pending: true };
      return { candidates: [{ mouse: 'm-1', displayName: '小晨', state: 'new', clashes: [], reason: null }] };
    }
    if (route === '/api/mouse-copy/candidates?device=laptop-01&direction=to_member') {
      return { candidates: [] };
    }
    throw new Error(`unexpected ${route}`);
  });
  const jobsStore = createMouseCopyJobsStore({ client, pollMs: 50 });
  t.after(() => jobsStore.dispose());
  const main = { id: 'link-main', name: '主力机', kind: 'link', role: 'main', state: 'ready' };

  const Dialog = load('MouseCopyDialog.jsx');
  const firstMount = await mount(h(Dialog, {
    client,
    devices: [client.device(), main],
    deviceClient: () => client,
    jobsStore,
    jobs: [],
    request: { trigger: 'joined', peerName: '主力机' },
    onClose() {},
  }));
  await settled();
  assert.equal(toHomeCalls, 1);

  await firstMount.unmount();
  await settled();

  const overlapMount = await mount(h(Dialog, {
    client,
    devices: [client.device(), main],
    deviceClient: () => client,
    jobsStore,
    jobs: [],
    request: { trigger: 'workspace_settings', workspaceId: 'm-1' },
    workspace: { id: 'm-1', displayName: '小晨', homeIdentity: { id: 'm-1' } },
    onClose() {},
  }));
  await settled();
  assert.equal(toHomeCalls, 1, '飞行中关框再从设置重开，复用在途通道不重复发并发请求');

  await act(async () => { firstGate.resolve({ pending: true }); });
  await settled();
  assert.match(overlapMount.container.textContent, /正在向主力机读取工作区清单/);
  assert.doesNotMatch(overlapMount.container.textContent, /这一边没有可复制的工作区/);

  await overlapMount.unmount();
  await settled();

  mode = 'ready';
  const secondMount = await mount(h(Dialog, {
    client,
    devices: [client.device(), main],
    deviceClient: () => client,
    jobsStore,
    jobs: [],
    request: { trigger: 'workspace_settings', workspaceId: 'm-1' },
    workspace: { id: 'm-1', displayName: '小晨', homeIdentity: { id: 'm-1' } },
    onClose() {},
  }));
  t.after(async () => {
    await secondMount.unmount();
    clearSharedCandidateChannels();
    globalThis.localStorage?.clear?.();
  });
  await settled();
  assert.equal(toHomeCalls, 2, 'pending 通道释放后重开仅发一次刷新');
  assert.match(secondMount.container.textContent, /小晨/);
});

test('批量复制失败行保留后台原句且不阻断其余；关框和后台重启后继续轮询，404 停转圈说清楚', async t => {
  let jobPolls = 0;
  let missingPolls = 0;
  const doneJobs = [];
  const client = makeClient('local', '笔记本', (route, opts) => {
    if (route === '/api/mouse-copy' && opts.method === 'POST') {
      if (opts.body.mouse === 'm-bad') {
        throw Object.assign(new Error('目标设备已有同名且被占用，没继续复制。'), { status: 409 });
      }
      return { job: { id: 'job-good', direction: 'to_home', device: 'laptop-01', mouse: 'm-good', state: 'running', step: '准备文件', error: null } };
    }
    if (route === '/api/mouse-copy/job-good') {
      jobPolls += 1;
      if (jobPolls === 1) return { id: 'job-good', state: 'running', step: '写入说明书', error: null };
      return { id: 'job-good', state: 'done', step: null, error: null, workspaceId: 'ws-new' };
    }
    if (route === '/api/mouse-copy/job-lost') {
      missingPolls += 1;
      throw Object.assign(new Error('没有这笔拷贝。'), { status: 404 });
    }
    throw new Error(`unexpected ${route}`);
  });

  const store1 = createMouseCopyJobsStore({ client, pollMs: 10, onJobDone: job => doneJobs.push(job) });
  const batch = await store1.startBatch([
    { key: 'k1', direction: 'to_home', device: 'laptop-01', mouse: 'm-bad', displayName: '坏工作区', mode: 'keep_both' },
    { key: 'k2', direction: 'to_home', device: 'laptop-01', mouse: 'm-good', displayName: '好工作区', mode: 'keep_both' },
  ]);
  assert.equal(batch[0].ok, false);
  assert.equal(batch[0].message, '目标设备已有同名且被占用，没继续复制。');
  assert.equal(batch[1].ok, true);
  store1.dispose();

  const stored = JSON.parse(globalThis.localStorage.getItem('mousecrew.mouseCopy.jobs.v1:local'));
  stored.push({ id: 'job-lost', direction: 'to_home', device: 'laptop-01', mouse: 'm-lost', displayName: '丢了的工作区', state: 'running', step: '复制中', error: null, peerName: '主力机' });
  globalThis.localStorage.setItem('mousecrew.mouseCopy.jobs.v1:local', JSON.stringify(stored));

  const store2 = createMouseCopyJobsStore({ client, pollMs: 10, onJobDone: job => doneJobs.push(job) });
  t.after(() => store2.dispose());
  await new Promise(resolve => setTimeout(resolve, 80));

  const finalJobs = store2.snapshot();
  const good = finalJobs.find(item => item.id === 'job-good');
  const lost = finalJobs.find(item => item.id === 'job-lost');
  assert.equal(good.state, 'done');
  assert.equal(doneJobs.length, 1);
  assert.equal(lost.state, 'missing');
  assert.equal(lost.error.message, '没有这笔拷贝。');
  assert.equal(missingPolls, 1, '404 后立即停轮询，不再转圈');
});

test('工作区设置「其他设备」：列已复制到设备并接入跨设备接力、无目标设备时复制入口置灰', async t => {
  const workspace = { id: 'ws-1', displayName: '工作助手', homeIdentity: { id: 'mouse-1' }, windows: ['w1'] };
  const opened = [];
  const peer = { id: 'ssh-peer', name: '家里的台式机', kind: 'ssh', state: 'ready' };
  const peerClient = makeClient('ssh-peer', '家里的台式机', {
    '/api/home-group': { kind: 'mousecrew', device: 'desk-01' },
  });
  const homeClient = makeClient('local', '主力机', route => {
    if (route === '/api/home-group') return { kind: 'standalone' };
    if (route === '/api/mouse-bodies?limit=200') return { mice: [{ mouse: 'mouse-1', devices: ['desk-01'] }] };
    if (route === '/api/mouse-copy/candidates?device=desk-01&direction=to_member') {
      return { candidates: [{ workspaceId: 'ws-1', mouse: 'mouse-1', displayName: '工作助手', state: 'there', clashes: [], reason: null }] };
    }
    throw new Error(`unexpected ${route}`);
  });

  const v = await render(t, 'WorkspaceOtherDevices.jsx', {
    workspace,
    client: homeClient,
    devices: [homeClient.device(), peer],
    deviceClient: id => (id === 'ssh-peer' ? peerClient : homeClient),
    jobs: [],
    onOpenCopy: req => opened.push(req),
  });
  assert.match(v.text(), /已复制到：家里的台式机/);
  assert.ok(v.root.querySelector('.workspace-cross-device-relay [role="switch"]'), '其他设备里接入跨设备接力开关');
  assert.equal(v.button('复制到其他设备…').disabled, true, '所有在线设备均已有副本时入口置灰');

  const noPeer = await render(t, 'WorkspaceOtherDevices.jsx', {
    workspace,
    client: homeClient,
    devices: [homeClient.device()],
    deviceClient: () => homeClient,
    jobs: [],
    onOpenCopy: req => opened.push(req),
  });
  assert.equal(noPeer.button('复制到其他设备…').disabled, true, '无其他设备时入口置灰');
});

test('设备页 archiveMove partial：展示被拒窗口与人话，打开复制并支持立即重新搬迁', async t => {
  const opened = [];
  let retries = 0;
  const bridge = {
    getHub: async () => ({
      ok: true,
      value: {
        devices: [{
          deviceId: 'ssh-1',
          archiveMove: {
            status: 'partial',
            windows: [
              { windowId: 'win-1', name: '工作助手', reason: 'not_registered' },
              { windowId: 'win-2', name: '审查助手', reason: 'import_conflict' },
            ],
          },
        }],
      },
    }),
    onHubEvent: () => () => {},
    retryHub: async () => { retries += 1; return { ok: true, value: { devices: [] } }; },
  };
  const v = await render(t, 'DeviceArchiveMove.jsx', {
    bridge,
    deviceId: 'ssh-1',
    onOpenCopy: req => opened.push(req),
  });
  assert.match(v.text(), /部分原话未能搬进家/);
  assert.match(v.text(), /工作助手/);
  assert.match(v.text(), /家里还没有这台设备的那扇窗口/);
  assert.match(v.text(), /审查助手/);
  assert.match(v.text(), /家里已收下的原话发生变化/);

  await click(v.button('复制工作区以处理…'));
  await settled();
  assert.equal(opened.length, 1);
  assert.equal(opened[0].trigger, 'archive_move');
  assert.equal(opened[0].retryHubOnDone, true);

  await click(v.button('立即重新搬迁'));
  await settled();
  assert.equal(retries, 1);
});

test('桌面工作手册冲突（s10、s11）：查看差异与两种保留均二次确认，确认后发 resolve 并刷新', async t => {
  const resolves = [];
  let resolved = false;
  const client = makeClient('local', '笔记本', (route, opts) => {
    if (route === '/api/workspaces/ws-1/docs-sync') {
      return {
        enabled: true,
        connected: true,
        conflicts: resolved ? [] : [{
          path: 'AGENTS.md',
          localSha: 'aaa',
          homeSha: 'bbb',
          localModifiedAt: '2026-12-04T01:00:00.000Z',
          homeDevice: 'home-mac',
          homeModifiedAt: '2026-12-04T02:00:00.000Z',
        }],
      };
    }
    if (route === '/api/workspaces/ws-1/docs-sync/conflict?path=AGENTS.md') {
      return {
        path: 'AGENTS.md',
        encoding: 'base64',
        local: { sha256: 'aaa', content: encodeBase64('第一行\n本机改的内容') },
        home: { sha256: 'bbb', content: encodeBase64('第一行\n另一台改的内容'), device: 'home-mac', modifiedAt: '2026-12-04T02:00:00.000Z' },
      };
    }
    if (route === '/api/workspaces/ws-1/docs-sync/resolve' && opts.method === 'POST') {
      resolves.push(opts.body);
      resolved = true;
      return { resolved: true, path: opts.body.path };
    }
    throw new Error(`unexpected ${route}`);
  });

  let refreshed = 0;
  const v = await render(t, 'WorkspaceDocsConflict.jsx', {
    client,
    workspaceId: 'ws-1',
    devices: [{ id: 'home-mac', name: '主力机' }],
    onResolved: () => { refreshed += 1; },
  });
  assert.match(v.text(), /工作手册有冲突：两台设备上都做了修改。/);
  assert.match(v.text(), /主力机/);

  await click(v.button('查看差异'));
  await settled();
  const diffDialog = v.root.querySelector('dialog.docs-conflict-dialog');
  assert.ok(diffDialog);
  assert.match(diffDialog.textContent, /本机改的内容/);
  assert.match(diffDialog.textContent, /另一台改的内容/);

  await click(button(diffDialog, '保留本机版本'));
  await settled();
  const confirm1 = v.root.querySelector('dialog.ui-confirm-dialog');
  assert.ok(confirm1);
  await click(button(confirm1, '取消'));
  await settled();
  assert.equal(resolves.length, 0);

  await click(button(diffDialog, '保留另一台的版本'));
  await settled();
  const confirm2 = v.root.querySelector('dialog.ui-confirm-dialog');
  assert.ok(confirm2);
  await click(button(confirm2, '确认保留另一台的版本'));
  await settled();

  assert.deepEqual(resolves, [{ path: 'AGENTS.md', keep: 'home' }]);
  assert.equal(refreshed, 1);
  assert.match(v.text(), /同步已恢复/);
});

test('成员从设备页「复制工作区以处理…」拷到家：关框后完成提示写家的名字、可直开工作区设置并触发 retryHub', async t => {
  const useMouseCopyHost = load('useMouseCopyHost.jsx');
  let polls = 0;
  let retries = 0;
  let crewRefreshes = 0;
  const client = makeClient('local', '笔记本', (route, opts) => {
    if (route === '/api/home-group') return { kind: 'mousecrew', device: 'laptop-01' };
    if (route === '/api/mouse-copy/candidates?device=laptop-01&direction=to_home') {
      return { candidates: [{ mouse: 'm-1', displayName: '小晨', state: 'new', clashes: [], reason: null }] };
    }
    if (route === '/api/mouse-copy/candidates?device=laptop-01&direction=to_member') {
      return { candidates: [] };
    }
    if (route === '/api/mouse-copy' && opts.method === 'POST') {
      return { job: { id: 'job-bg', direction: 'to_home', device: 'laptop-01', mouse: 'm-1', state: 'running', step: '准备中', error: null } };
    }
    if (route === '/api/mouse-copy/job-bg') {
      polls += 1;
      return { id: 'job-bg', state: 'done', step: null, error: null, workspaceId: 'ws-1' };
    }
    throw new Error(`unexpected ${route}`);
  }, { bridge: {
    getHub: async () => ({ ok: true, value: { devices: [{ deviceId: 'local', archiveMove: { status: 'partial', windows: [{ windowId: 'win-1', name: '工作助手', reason: 'not_registered' }] } }] } }),
    onHubEvent: () => () => {},
    retryHub: async () => { retries += 1; return { ok: true }; },
  } });
  const DeviceArchiveMove = load('DeviceArchiveMove.jsx');

  const main = { id: 'link-main', name: '主力机', kind: 'link', role: 'main', state: 'ready' };
  const crew = {
    workspaces: [{ id: 'ws-1', displayName: '小晨', homeIdentity: { id: 'm-1' } }],
    refreshCrew: () => { crewRefreshes += 1; },
  };
  function HostProbe() {
    const host = useMouseCopyHost({ client, devices: [client.device(), main], deviceClient: () => client, crew, onActivateDevice() {} });
    return h('div', null,
      h(DeviceArchiveMove, { bridge: client.bridge, deviceId: client.deviceId, onOpenCopy: host.openCopy }),
      h('span', { 'data-settings-id': host.workspaceSettingsId || '' }, host.workspaceSettingsId || 'none'),
      host.notice,
      host.dialog,
    );
  }
  const mounted = await mount(h(HostProbe));
  t.after(async () => {
    await mounted.unmount();
    clearSharedCandidateChannels();
    globalThis.localStorage?.clear?.();
  });
  await settled();

  await settled();
  await click(button(mounted.container, '复制工作区以处理…'));
  await settled();
  const dialogText = mounted.container.querySelector('dialog.mouse-copy-dialog').textContent;
  assert.match(dialogText, /处理笔记本加入家时未能搬进家的工作区/);
  assert.match(dialogText, /笔记本 → 主力机/);
  const check = mounted.container.querySelector('input[type="checkbox"]');
  await click(check);
  await settled();
  await click(button(mounted.container, '复制（1）'));
  await settled();
  await click(button(mounted.container, '在后台继续并关闭'));
  await settled();
  assert.equal(mounted.container.querySelector('dialog.mouse-copy-dialog'), null);

  await act(async () => { await new Promise(resolve => setTimeout(resolve, 1700)); });
  await settled();
  assert.ok(polls >= 1);
  assert.equal(retries, 1, 'archive_move 复制完成后自动调 retryHub');
  assert.ok(crewRefreshes >= 1);
  assert.match(mounted.container.textContent, /「小晨」工作区已复制到 主力机。/);

  await click(button(mounted.container, '工作区设置'));
  await settled();
  assert.equal(mounted.container.querySelector('[data-settings-id]').dataset.settingsId, 'ws-1');
});

test('家这头加入后指定的新设备还没报出台号时只等它，不改问已在线的别台', async t => {
  const local = { id: 'local', name: '笔记本', kind: 'local', state: 'ready' };
  const known = { id: 'ssh-b', name: '已有成员 B', kind: 'ssh', state: 'ready' };
  const joined = { id: 'ssh-c', name: '刚加入 C', kind: 'ssh', state: 'ready' };
  const client = makeClient('local', '笔记本', route => {
    if (route === '/api/home-group') return { kind: 'none' };
    if (route.startsWith('/api/mouse-bodies')) return { mice: [] };
    throw new Error(`unexpected ${route}`);
  });
  const peerClient = id => ({ api: async () => (id === joined.id ? { kind: 'none' } : { kind: 'mousecrew', device: 'roster-b' }) });
  const jobsStore = createMouseCopyJobsStore({ client, pollMs: 50 });
  t.after(() => jobsStore.dispose());
  const v = await render(t, 'MouseCopyDialog.jsx', {
    client,
    devices: [local, known, joined],
    deviceClient: peerClient,
    jobsStore,
    jobs: [],
    request: { trigger: 'joined', targetDeviceId: joined.id, peerName: joined.name },
    onClose() {},
  });
  assert.match(v.text(), /正在等刚加入 C连上家/);
  assert.equal(client.calls.filter(call => call.route.includes('/api/mouse-copy')).length, 0);
  assert.equal(v.root.querySelector('#mouse-copy-peer'), null);
});

test('家这头从成员拷回本机：完成提示写本机，工作区设置打开本机收下的那个工作区', async t => {
  const useMouseCopyHost = load('useMouseCopyHost.jsx');
  const client = makeClient('local', '笔记本', (route, opts) => {
    if (route === '/api/home-group') return { kind: 'none' };
    if (route.startsWith('/api/mouse-bodies')) return { mice: [] };
    if (route === '/api/mouse-copy/candidates?device=roster-b&direction=to_member') return { candidates: [] };
    if (route === '/api/mouse-copy/candidates?device=roster-b&direction=to_home') {
      return { candidates: [{ mouse: 'm-b', displayName: '原话工作区', state: 'new', clashes: [], reason: null }] };
    }
    if (route === '/api/mouse-copy' && opts.method === 'POST') return { job: { ...opts.body, id: 'job-back', state: 'running' } };
    if (route === '/api/mouse-copy/job-back') return { id: 'job-back', state: 'done', workspaceId: 'home-result' };
    throw new Error(`unexpected ${route}`);
  });
  const member = { id: 'ssh-b', name: '成员 B', kind: 'ssh', state: 'ready' };
  const crew = { workspaces: [{ id: 'unrelated', displayName: '别的工作区' }, { id: 'home-result', displayName: '原话工作区' }], refreshCrew() {} };
  function HostProbe() {
    const host = useMouseCopyHost({ client, devices: [client.device(), member], deviceClient: () => ({ api: async () => ({ kind: 'mousecrew', device: 'roster-b' }) }), crew, onActivateDevice() {} });
    return h('div', null,
      h('button', { type: 'button', onClick: () => host.openCopy({ trigger: 'manual' }) }, 'open-copy'),
      h('span', { 'data-settings-id': host.workspaceSettingsId || '' }),
      host.notice,
      host.dialog,
    );
  }
  const mounted = await mount(h(HostProbe));
  t.after(async () => {
    await mounted.unmount();
    clearSharedCandidateChannels();
    globalThis.localStorage?.clear?.();
  });
  await settled();
  await click(button(mounted.container, 'open-copy'));
  await settled();
  await settled();
  await click(mounted.container.querySelector('input[type="checkbox"]'));
  await settled();
  await click(button(mounted.container, '复制（1）'));
  await settled();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 1700)); });
  await settled();
  assert.match(mounted.container.querySelector('.mouse-copy-done-notice').textContent, /「原话工作区」工作区已复制到 笔记本。/);
  await click(button(mounted.container, '工作区设置'));
  await settled();
  assert.equal(mounted.container.querySelector('[data-settings-id]').dataset.settingsId, 'home-result');
});

test('一批几笔复制：全部结束后才结算一次，不在第一笔完成时结算', async t => {
  let lateDone = false;
  const client = makeClient('local', '笔记本', (route, opts) => {
    if (route === '/api/mouse-copy' && opts.method === 'POST') return { job: { ...opts.body, id: opts.body.mouse, state: 'running' } };
    if (route === '/api/mouse-copy/early') return { state: 'done', workspaceId: 'ws-early' };
    if (route === '/api/mouse-copy/late') return lateDone ? { state: 'done', workspaceId: 'ws-late' } : { state: 'running' };
    throw new Error(`unexpected ${route}`);
  });
  const done = [];
  const settledBatches = [];
  const store = createMouseCopyJobsStore({ client, pollMs: 10, onJobDone: job => done.push(job.id), onBatchSettled: batch => settledBatches.push(batch.map(job => `${job.id}:${job.state}`)) });
  t.after(() => store.dispose());
  await store.startBatch(['early', 'late'].map(mouse => ({ key: mouse, direction: 'to_home', device: 'laptop-01', mouse, mode: 'new' })), { retryHubOnDone: true });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(done, ['early']);
  assert.deepEqual(settledBatches, []);
  lateDone = true;
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(done, ['early', 'late']);
  assert.deepEqual(settledBatches, [['early:done', 'late:done']]);
});

test('一批里第一笔已成功、其余 20 笔还在拷时重开界面：之后其余都失败，整批照样结算并带上成功那笔', async t => {
  let finished = false;
  const mice = Array.from({ length: 21 }, (_, index) => `m-${index}`);
  const client = makeClient('local', '笔记本', (route, opts) => {
    if (route === '/api/mouse-copy' && opts.method === 'POST') return { job: { ...opts.body, id: opts.body.mouse, state: opts.body.mouse === 'm-0' ? 'done' : 'running' } };
    if (route.startsWith('/api/mouse-copy/m-')) return finished ? { state: 'failed', error: { code: 'copy_failed', message: '拷贝失败。' } } : { state: 'running' };
    throw new Error(`unexpected ${route}`);
  });
  t.after(() => globalThis.localStorage?.clear?.());
  const before = createMouseCopyJobsStore({ client, pollMs: 60_000 });
  await before.startBatch(mice.map(mouse => ({ key: mouse, direction: 'to_home', device: 'laptop-01', mouse, mode: 'new' })), { retryHubOnDone: true });
  before.dispose();

  finished = true;
  const settledBatches = [];
  const reopened = createMouseCopyJobsStore({ client, pollMs: 10, onBatchSettled: batch => settledBatches.push(batch.filter(job => job.state === 'done').map(job => job.id)) });
  t.after(() => reopened.dispose());
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(settledBatches, [['m-0']]);
});
