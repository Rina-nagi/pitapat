const test = require('node:test');
const assert = require('node:assert/strict');
const AppUpdates = require('../desktop/main/AppUpdates');
const agentsAtWork = require('../desktop/main/agentsAtWork');

const settle = async () => { for (let index = 0; index < 8; index += 1) await Promise.resolve(); };

function fakeUpdater() {
  const handlers = new Map();
  return {
    checks: 0,
    installs: 0,
    on(event, handler) { handlers.set(event, handler); },
    async checkForUpdates() { this.checks += 1; },
    quitAndInstall() { this.installs += 1; },
    emit(event, value) { handlers.get(event)?.(value); },
  };
}

function fixture(t, { statuses = async () => ({}), response = 1 } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const updater = fakeUpdater(), asked = [], published = [], quitForUpdate = [];
  const updates = new AppUpdates({
    updater,
    statuses,
    dialog: async version => { asked.push(version); return { response }; },
    tell: snapshot => published.push(snapshot),
    quitForUpdate: install => quitForUpdate.push(install),
  });
  updates.start();
  return { updater, updates, asked, published, quitForUpdate };
}

test('「有窗口在干活」只认 busy / starting，三处共用这一份', () => {
  assert.deepEqual(agentsAtWork({ a: { state: 'idle' }, b: { state: 'busy' }, c: { state: 'starting' }, d: { state: 'error' } }), [
    { state: 'busy' }, { state: 'starting' },
  ]);
  assert.deepEqual(agentsAtWork({}), []);
});

test('启动 60 秒后查一次、之后每 6 小时一次；查着或下着不另起一次', async t => {
  const { updater, updates } = fixture(t);
  assert.equal(updater.autoDownload, true);
  assert.equal(updater.autoInstallOnAppQuit, false);
  t.mock.timers.tick(59 * 1000);
  await settle();
  assert.equal(updater.checks, 0);
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(updater.checks, 1);
  assert.equal(updates.snapshot().state, 'latest');
  t.mock.timers.tick(6 * 60 * 60 * 1000);
  await settle();
  assert.equal(updater.checks, 2);
  updater.emit('update-available', { version: '9.0.2' });
  assert.deepEqual(updates.snapshot(), { supported: true, state: 'downloading', version: '9.0.2', error: null });
  await updates.check(true);
  assert.equal(updater.checks, 2);
});

test('下好且没窗口在干活才弹一次；点稍后这次启动不再问同一版，手动检查照问', async t => {
  const { updater, asked, updates } = fixture(t);
  updater.emit('update-available', { version: '9.0.2' });
  updater.emit('update-downloaded', { version: '9.0.2' });
  await settle();
  assert.deepEqual(asked, ['9.0.2']);
  assert.equal(updates.snapshot().state, 'ready');
  updater.emit('update-downloaded', { version: '9.0.2' });
  await settle();
  assert.deepEqual(asked, ['9.0.2']);
  await updates.check(true);
  await settle();
  assert.deepEqual(asked, ['9.0.2', '9.0.2']);
  await updates.check(true);
  await settle();
  assert.deepEqual(asked, ['9.0.2', '9.0.2', '9.0.2']);
});

test('两个版本连着发：上一版点过稍后，下一版照样问', async t => {
  const { updater, asked } = fixture(t);
  updater.emit('update-available', { version: '9.0.2' });
  updater.emit('update-downloaded', { version: '9.0.2' });
  await settle();
  updater.emit('update-available', { version: '9.0.3' });
  updater.emit('update-downloaded', { version: '9.0.3' });
  await settle();
  assert.deepEqual(asked, ['9.0.2', '9.0.3']);
});

test('有窗口在干活就每 30 秒再看一次；状态读不到当作还在干活', async t => {
  let mode = 'busy';
  const { updater, asked } = fixture(t, {
    statuses: async () => {
      if (mode === 'throw') throw new Error('后台重启中');
      return mode === 'busy' ? { one: { state: 'busy' }, two: { state: 'idle' } } : { one: { state: 'idle' } };
    },
  });
  updater.emit('update-downloaded', { version: '9.0.2' });
  await settle();
  assert.deepEqual(asked, []);
  t.mock.timers.tick(30 * 1000);
  await settle();
  assert.deepEqual(asked, []);
  mode = 'throw';
  t.mock.timers.tick(30 * 1000);
  await settle();
  assert.deepEqual(asked, []);
  mode = 'idle';
  t.mock.timers.tick(30 * 1000);
  await settle();
  assert.deepEqual(asked, ['9.0.2']);
});

test('后台查、下出的错只记日志不弹，状态回空闲；手动检查才把原因说成人话', async t => {
  const { updater, asked, updates } = fixture(t);
  updater.emit('error', Object.assign(new Error('Unable to find latest version on GitHub'), { code: 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND' }));
  await settle();
  assert.deepEqual(asked, []);
  assert.deepEqual(updates.snapshot(), { supported: true, state: 'idle', version: null, error: null });
  for (const [error, copy] of [
    [Object.assign(new Error('Unable to find latest version on GitHub'), { code: 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND' }), '还没有可用的版本。'],
    [new Error('Cannot find latest-mac.yml in the latest release artifacts'), '还没有可用的版本。'],
    [new Error('getaddrinfo ENOTFOUND api.github.com'), '连不上公开仓，检查网络后再试。'],
    [new Error('some other updater failure'), 'some other updater failure'],
  ]) {
    const pending = updates.check(true);
    updater.emit('error', error);
    await pending;
    assert.deepEqual(updates.snapshot(), { supported: true, state: 'error', version: null, error: copy });
  }
});

test('点现在重启：先交出装包那一步、让 App 退出，装包在收尾里才真正调；装的时候不再接新的', async t => {
  const { updater, asked, quitForUpdate, updates } = fixture(t, { response: 0 });
  updater.emit('update-downloaded', { version: '9.0.2' });
  await settle();
  assert.deepEqual(asked, ['9.0.2']);
  assert.equal(quitForUpdate.length, 1);
  assert.equal(updater.installs, 0);
  quitForUpdate[0]();
  assert.equal(updater.installs, 1);
  await updates.check(true);
  assert.deepEqual(asked, ['9.0.2']);
  assert.deepEqual(quitForUpdate, [quitForUpdate[0]]);
});
test('手动查无 Release：库先发 error 再 reject，设置页要留着原因，不回到空闲', async t => {
  const updater = fakeUpdater(), asked = [];
  const error = Object.assign(new Error('Unable to find latest version on GitHub'), { code: 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND' });
  updater.checkForUpdates = async function () { this.checks += 1; this.emit('error', error); throw error; };
  const updates = new AppUpdates({ updater, statuses: async () => ({}), dialog: async version => { asked.push(version); return { response: 1 }; },
    tell: () => {}, quitForUpdate: () => {} });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const snapshot = await updates.check(true);
  assert.deepEqual(snapshot, { supported: true, state: 'error', version: null, error: '还没有可用的版本。' });
  assert.deepEqual(asked, []);
});

test('已下好、在等窗口空下来时手动检查会再查一次；查到同一版不重下', async t => {
  let working = true;
  const { updater, asked, updates } = fixture(t, { statuses: async () => (working ? { one: { state: 'busy' } } : {}) });
  updater.emit('update-downloaded', { version: '9.0.2' });
  await settle();
  assert.deepEqual(asked, []);
  const before = updater.checks;
  working = false;
  await updates.check(true);
  assert.equal(updater.checks, before + 1, '手动检查要发起一次查询');
  assert.deepEqual(asked, ['9.0.2'], '查完还是这一版就照常问一次');
});

test('弹框前那轮状态读回来时已经换成新版或开始下载：旧结果不弹、也不排下一轮', async t => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const asked = [];
  const updater = fakeUpdater();
  const updates = new AppUpdates({ updater, statuses: () => pending, dialog: async version => { asked.push(version); return { response: 1 }; },
    tell: () => {}, quitForUpdate: () => {} });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  updates.start();
  updater.emit('update-downloaded', { version: '9.0.2' });
  await settle();
  updater.emit('update-available', { version: '9.0.3' });
  updater.emit('update-downloaded', { version: '9.0.3' });
  release({});
  await settle();
  assert.deepEqual(asked, ['9.0.3'], '只问当前已下好的那一版');
  t.mock.timers.tick(30 * 1000);
  await settle();
  assert.deepEqual(asked, ['9.0.3'], '旧那版不会再排一轮');
});

test('已下好、手动检查时断网：原因留在状态里，不回到「一切正常」', async t => {
  const { updater, updates } = fixture(t);
  updater.emit('update-downloaded', { version: '9.0.2' });
  await settle();
  updater.checkForUpdates = async function () { this.checks += 1; throw new Error('getaddrinfo ENOTFOUND api.github.com'); };
  const snapshot = await updates.check(true);
  assert.equal(snapshot.state, 'ready');
  assert.equal(snapshot.version, '9.0.2');
  assert.equal(snapshot.error, '连不上公开仓，检查网络后再试。');
});

test('对话框开着时定时那轮不查；问的是哪一版就装哪一版，换了新版不替她先装', async t => {
  const asked = [];
  const updater = fakeUpdater();
  const quitForUpdate = [];
  const updates = new AppUpdates({ updater, statuses: async () => ({}), quitForUpdate: install => quitForUpdate.push(install),
    tell: () => {}, dialog: version => new Promise(resolve => { asked.push({ version, resolve }); }) });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  updates.start();
  updater.emit('update-downloaded', { version: '9.0.2' });
  await settle();
  assert.deepEqual(asked.map(item => item.version), ['9.0.2']);
  const checksBefore = updater.checks;
  t.mock.timers.tick(6 * 60 * 60 * 1000);
  await settle();
  assert.equal(updater.checks, checksBefore, '对话框开着时定时那轮不该发起查询');
  updater.emit('update-available', { version: '9.0.3' });
  updater.emit('update-downloaded', { version: '9.0.3' });
  await settle();
  asked[0].resolve({ response: 0 });
  await settle();
  assert.deepEqual(quitForUpdate, [], '她点的是 9.0.2 的框，不能拿 9.0.3 去装');
  assert.deepEqual(asked.map(item => item.version), ['9.0.2', '9.0.3'], '换版以后重新问她一次');
});

test('点过稍后，之前排下的 30 秒那轮不会把同一版再问一次', async t => {
  let release;
  const asked = [], pending = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const updater = fakeUpdater();
  const updates = new AppUpdates({ updater, statuses: async () => { calls += 1; return calls === 1 ? { one: { state: 'busy' } } : {}; },
    tell: () => {}, quitForUpdate: () => {}, dialog: async version => { asked.push(version); return { response: 1 }; } });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  updates.start();
  updater.emit('update-downloaded', { version: '9.0.2' });
  await settle();
  t.mock.timers.tick(30 * 1000);
  await settle();
  assert.deepEqual(asked, ['9.0.2']);
  t.mock.timers.tick(30 * 1000);
  await settle();
  assert.deepEqual(asked, ['9.0.2'], '同一版点了稍后就不再问');
  assert.equal(pending instanceof Promise, true);
  release({});
});

test('框子问 9.0.2 时下好了 9.0.3，点稍后：记下的是问的那一版，之后定时照问新版', async t => {
  let release, asked = [];
  const updater = fakeUpdater();
  const updates = new AppUpdates({ updater, statuses: async () => ({}), tell: () => {}, quitForUpdate: () => {},
    dialog: version => new Promise(resolve => { asked.push(version); release = resolve; }) });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  updates.start();
  updater.emit('update-downloaded', { version: '9.0.2' });
  await settle();
  assert.deepEqual(asked, ['9.0.2']);
  updater.emit('update-available', { version: '9.0.3' });
  updater.emit('update-downloaded', { version: '9.0.3' });
  await settle();
  release({ response: 1 });
  await settle();
  assert.equal(updates.snapshot().state, 'ready');
  t.mock.timers.tick(6 * 60 * 60 * 1000);
  await settle();
  assert.deepEqual(asked, ['9.0.2', '9.0.3'], '点稍后以后，定时那轮要问新版');
});
