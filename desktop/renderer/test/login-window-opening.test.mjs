import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { openingFixture, openingRow, openingWorkspaces, openingDeferred, openingFlush, openingLogin, openingDeviceFixture } from './login-window-opening-fixture.mjs';
const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');
const code = buildSync({ entryPoints: [fileURLToPath(new URL('../src/LoginDialog.jsx', import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: { '.css': 'empty' } }).outputFiles[0].text;
const mod = { exports: {} }; vm.runInNewContext(code, { module: mod, exports: mod.exports, require });
const markup = flow => renderToStaticMarkup(React.createElement(mod.exports.default, { flow, workspaces: flow.state.workspaces, windows: flow.state.windows, onClose() {} }));
const starts = h => h.requests.filter(row => row.route === '/api/login');
const optionsReads = h => h.requests.filter(row => row.route === '/api/window-open-options');
const side = flow => flow.opening.set('windowKind', 'side');
const existing = async flow => { flow.opening.set('topicMode', 'existing'); flow.opening.set('topicChoice', 'thread:已有主线'); await openingFlush(); };
const newTopic = flow => { side(flow); flow.opening.set('topicMode', 'new'); flow.opening.set('topic', '  新主线  '); };

for (const main of [true, false]) {
  const label = main ? 'no main' : 'main exists';
  const make = async t => {
    const row = openingRow(); row.canOpen.main = main ? { ok: true } : { ok: false, code: 'main_window_exists', error: '已经有主窗：样鼠' };
    const h = openingFixture({ row }); t.after(() => h.flow.dispose()); await h.flow.connect(); return h;
  };
  test(`opening matrix ${label}: default follows canOpen, not mainWindow or roster count`, async t => {
    const h = await make(t);
    assert.equal(h.flow.state.windowKind, main ? 'main' : 'side');
    const html = markup(h.flow), button = html.match(/<button[^>]*aria-pressed="[^"]*"[^>]*>主窗<\/button>/)?.[0];
    assert.ok(button); assert.equal(button.includes('disabled'), !main);
    assert.equal(html.includes('已经有主窗：样鼠'), false);
    assert.equal(html.includes('aria-label="新窗口名字"'), main);
  });
  test(`opening matrix ${label}: side requires topic, existing line continues`, async t => {
    const { flow } = await make(t); side(flow);
    assert.equal(flow.canNext(), false); assert.match(markup(flow), /请先选择或填写线程主题/);
    await existing(flow); assert.equal(flow.canNext(), true);
    assert.match(markup(flow), /样张项目 · 已有主线/); assert.doesNotMatch(markup(flow), /aria-label="新窗口名字"/);
  });
  test(`opening matrix ${label}: new topic allows no project and uses recent default`, async t => {
    const h = await make(t), { flow } = h; newTopic(flow);
    assert.equal(flow.state.topicProject, 'project'); assert.equal(flow.canNext(), true); assert.match(markup(flow), /已选最近用的项目/);
    flow.opening.set('topicProject', ''); assert.equal(flow.canNext(), true); assert.doesNotMatch(markup(flow), /新主题还需要选一个项目/);
    assert.match(markup(flow), /不选也行，先放在「未分组」，立项时再挂/);
    assert.deepEqual(flow.opening.payload(), { topic: '新主线' });
    flow.opening.set('topicProject', 'project'); flow.setDisplayName('must-not-send');
    await openingLogin(flow);
    const body = starts(h)[0].body;
    assert.equal(body.topic, '新主线'); assert.equal(body.project, 'project'); assert.equal(Object.hasOwn(body, 'displayName'), false);
  });
  test(`opening matrix ${label}: only topic continues and sends no project`, async t => {
    const row = openingRow(); row.recentProject = '';
    const h = openingFixture({ row, projects: [] }); t.after(() => h.flow.dispose()); await h.flow.connect(); newTopic(h.flow);
    assert.equal(h.flow.state.topicProject, ''); assert.equal(h.flow.canNext(), true);
    assert.doesNotMatch(markup(h.flow), /新主题还需要选一个项目/);
    await openingLogin(h.flow);
    assert.equal(starts(h)[0].body.topic, '新主线'); assert.equal(Object.hasOwn(starts(h)[0].body, 'project'), false);
  });
  for (const [status, code, error] of [[409, 'main_window_exists', '别人刚建了主窗'], [409, 'home_identity_pending', '还没家里身份'], [400, 'invalid_topic', '线程主题不合法']]) {
    test(`opening matrix ${label}: ${status} ${code} keeps last step and draft`, async t => {
      const h = await make(t); newTopic(h.flow); await openingLogin(h.flow);
      h.emit({ type: 'login_error', code: 'window_failed', window: { status, code, error } });
      assert.equal(h.flow.state.step, 3); assert.equal(h.flow.state.topic, '  新主线  '); assert.equal(h.flow.state.topicProject, 'project');
      assert.match(markup(h.flow), new RegExp(error)); assert.match(markup(h.flow), new RegExp(code)); assert.deepEqual(h.completed, []); assert.deepEqual(h.closed, []);
    });
  }
  test(`opening matrix ${label}: queued completion notifies and closes without selecting empty id`, async t => {
    const h = await make(t); newTopic(h.flow); await openingLogin(h.flow);
    h.emit({ type: 'login_completed', queued: true, workspaceId: 'desk', thread: '新主线' });
    assert.deepEqual(h.notices, ['排上队了，有空位就开']); assert.deepEqual(h.closed, [true]); assert.deepEqual(h.completed, []); assert.equal(h.flow.state.error, '');
  });
  test(`opening matrix ${label}: idle two minutes reads once; workspace change reads again`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    const h = await make(t); side(h.flow); await existing(h.flow);
    t.mock.timers.tick(120000); await openingFlush();
    h.flow.setWorkspaces([...openingWorkspaces]); h.flow.setWindows({ ...h.flow.state.windows }); await h.flow.chooseWindow('');
    assert.equal(optionsReads(h).length, 1); assert.equal(h.requests.filter(row => row.route === '/api/projects?archived=all').length, 1);
    await h.flow.chooseWorkspace('other'); assert.equal(optionsReads(h).length, 2); assert.equal(h.flow.state.topicChoice, '');
  });
}

for (const kind of ['local', 'ssh']) test(`new project uses selected ${kind} client, cancel keeps selection and success selects returned project`, async t => {
  const h = openingFixture({ kind }); t.after(() => h.flow.dispose()); await h.flow.connect(); newTopic(h.flow);
  const { flow } = h;
  assert.match(markup(flow), /value="new-project">新建项目/);
  flow.opening.chooseProject('new-project');
  assert.equal(flow.state.topicProject, 'project'); assert.equal(flow.state.creatingProject, true);
  assert.match(markup(flow), /新建一个空项目/);
  flow.opening.set('creatingProject', false);
  assert.equal(flow.state.topicProject, 'project'); assert.doesNotMatch(markup(flow), /新建一个空项目/);
  flow.opening.chooseProject(''); flow.opening.chooseProject('new-project'); flow.opening.set('creatingProject', false);
  assert.equal(flow.state.topicProject, '');
  flow.opening.chooseProject('new-project');
  flow.opening.createdProject({ id: 'new-id', name: '刚建好的项目', prefix: 'NP' });
  assert.equal(flow.state.topicProject, 'new-id'); assert.equal(flow.state.creatingProject, false);
  assert.match(markup(flow), /value="new-id" selected="">刚建好的项目/);
  assert.deepEqual(flow.opening.payload(), { topic: '新主线', project: 'new-id' });
  flow.opening.chooseProject('new-project'); await flow.chooseWorkspace('other');
  assert.equal(flow.state.creatingProject, false);
  flow.opening.createdProject({ id: 'late-id', name: '旧页面的回包' });
  assert.equal(flow.state.openingProjects.some(project => project.id === 'late-id'), false);
});

for (const status of [200, 409, 503]) test(`C-002 project listing ${status} controls creation without a discovery scan`, async t => {
  const h = openingFixture({ projects: [{ id: 'project', name: '样张项目' }, { id: 'archived', name: '归档项目', archived: true }] }); t.after(() => h.flow.dispose());
  const api = h.client.api;
  h.client.api = (route, options) => {
    if (route === '/api/projects?archived=all' && status !== 200) { h.requests.push({ route, ...options }); return Promise.reject(Object.assign(Error('project listing failed'), { status })); }
    return api(route, options);
  };
  await h.flow.connect(); newTopic(h.flow);
  assert.equal(h.flow.state.openingStatus, status === 503 ? 'failed' : 'ready');
  assert.equal(h.flow.state.openingProjectWritable, status === 200);
  assert.equal(h.flow.canNext(), status !== 503);
  assert.equal(markup(h.flow).includes('value="new-project"'), status === 200);
  assert.equal(markup(h.flow).includes('归档项目'), false);
  assert.deepEqual(h.requests.filter(row => row.route.startsWith('/api/projects')).map(row => row.route), status === 409 ? ['/api/projects?archived=all', '/api/projects'] : ['/api/projects?archived=all']);
  if (status === 409) { h.flow.opening.chooseProject('new-project'); assert.equal(h.flow.state.creatingProject, false); h.flow.opening.chooseProject(''); assert.deepEqual(h.flow.opening.payload(), { topic: '新主线' }); }
});

for (const status of [200, 409]) for (const archived of [true, false]) test(`recent project no longer selectable: status=${status}, archived=${archived}`, async t => {
  const row = openingRow(); row.recentProject = 'unavailable';
  const projects = [{ id: 'project', name: '样张项目' }, ...(archived ? [{ id: 'unavailable', name: '归档项目', archived: true }] : [])];
  const h = openingFixture({ row, projects }); t.after(() => h.flow.dispose());
  const api = h.client.api;
  h.client.api = (route, options) => route === '/api/projects?archived=all' && status === 409 ? Promise.reject(Object.assign(Error('readonly'), { status })) : api(route, options);
  await h.flow.connect(); newTopic(h.flow);
  assert.equal(h.flow.state.topicProject, ''); assert.equal(h.flow.canNext(), true);
  assert.doesNotMatch(markup(h.flow), /归档项目|已选最近用的项目/);
  await openingLogin(h.flow);
  assert.equal(starts(h)[0].body.topic, '新主线'); assert.equal(Object.hasOwn(starts(h)[0].body, 'project'), false);
});

test('main payload carries displayName but neither topic nor project', async t => {
  const h = openingFixture(); t.after(() => h.flow.dispose()); await h.flow.connect(); h.flow.setDisplayName(' 新名字 '); await openingLogin(h.flow);
  assert.equal(starts(h)[0].body.displayName, '新名字'); assert.equal(Object.hasOwn(starts(h)[0].body, 'topic'), false); assert.equal(Object.hasOwn(starts(h)[0].body, 'project'), false);
});
for (const collected of [false, true]) test(`existing side collected=${collected}: no login, only existing action`, async t => {
  const h = openingFixture({ sides: [{ thread: '已有主线', id: 'side', collected }] }); t.after(() => h.flow.dispose()); await h.flow.connect(); side(h.flow); await existing(h.flow);
  assert.match(markup(h.flow), /这条线上已经有它的副窗/); assert.match(markup(h.flow), /去那个窗口/);
  await h.flow.next(); assert.equal(starts(h).length, 0); assert.deepEqual(h.completed, ['side']); assert.deepEqual(h.resumed, collected ? ['side'] : []);
});
test('resume failure stays visible, double clicks are locked, late success after closing cannot navigate', async t => {
  let gate = openingDeferred(); const h = openingFixture({ sides: [{ thread: '已有主线', id: 'side', collected: true }], resume: () => gate.promise }); t.after(() => h.flow.dispose()); await h.flow.connect(); side(h.flow); await existing(h.flow);
  const first = h.flow.next(); await h.flow.next(); assert.deepEqual(h.resumed, ['side']); assert.equal(h.flow.canNext(), false);
  gate.reject(Error('接回被后台拒绝')); await first; assert.match(markup(h.flow), /接回被后台拒绝/); assert.deepEqual(h.completed, []); assert.equal(h.flow.state.topicChoice, 'thread:已有主线');
  gate = openingDeferred(); const second = h.flow.next(); h.flow.dispose(); gate.resolve({ ok: true }); await second; assert.deepEqual(h.completed, []);
});
test('changed backend gates and the sides under the thread alone control the form', async t => {
  const row = openingRow(), h = openingFixture({ row }); t.after(() => h.flow.dispose()); await h.flow.connect();
  assert.equal(h.flow.state.windowKind, 'main');
  row.canOpen.main = { ok: false, error: '旧窗口要整理', code: 'main_window_ambiguous' };
  h.sides.push({ thread: '已有主线', id: 'side', collected: false });
  await h.flow.opening.retry(); assert.equal(h.flow.state.windowKind, 'side'); await existing(h.flow); assert.match(markup(h.flow), /去那个窗口/);
  row.canOpen.side = { ok: false, code: 'home_identity_pending', error: '先登记家里身份' };
  await h.flow.opening.retry(); await existing(h.flow); assert.equal(h.flow.canNext(), false); assert.match(markup(h.flow), /先登记家里身份/);
});
for (const old of ['404', 'missing-canOpen']) test(`legacy ${old} hides choice and preserves ordinary login and backend errors`, async t => {
  const row = openingRow(); delete row.canOpen;
  const h = openingFixture({ row, ...(old === '404' ? { readOptions: async () => { throw Object.assign(Error('Not found'), { status: 404 }); } } : {}) });
  t.after(() => h.flow.dispose()); await h.flow.connect(); assert.equal(h.flow.canNext(), true); assert.match(markup(h.flow), /这台后台太旧，不能选主窗副窗/); assert.doesNotMatch(markup(h.flow), /aria-label="窗口类型"/);
  await openingLogin(h.flow); h.emit({ type: 'login_error', code: 'window_failed', window: { code: 'main_window_exists', error: '已有主窗' } });
  assert.equal(h.flow.state.step, 3); assert.match(markup(h.flow), /已有主窗/); assert.deepEqual(h.closed, []);
});
test('locked workspaces keep direct create, no new reads or selectors, even after switching', async t => {
  const h = openingFixture({ workspaceId: 'locked' }); t.after(() => h.flow.dispose()); await h.flow.connect();
  assert.equal(optionsReads(h).length, 0); assert.doesNotMatch(markup(h.flow), /窗口类型|线程主题|后台太旧/); assert.equal(h.flow.canNext(), true);
  await h.flow.next(); assert.deepEqual(starts(h)[0].body, { workspaceId: 'locked' });
  h.emit({ type: 'login_error', code: 'window_failed', window: { code: 'locked_workspace', error: '锁定工作区不能开' } });
  assert.match(markup(h.flow), /锁定工作区不能开/); assert.deepEqual(h.closed, []);
  await h.flow.chooseWorkspace('desk'); assert.equal(optionsReads(h).length, 1);
  await h.flow.chooseWorkspace('locked'); assert.equal(optionsReads(h).length, 1); assert.equal(h.flow.state.openingOptions, null);
});
test('replacement never reads window options or adds topic', async t => {
  const h = openingFixture({ windowId: 'main' }); t.after(() => h.flow.dispose()); await h.flow.connect();
  assert.equal(optionsReads(h).length, 0); assert.equal(h.flow.state.step, 1); assert.doesNotMatch(markup(h.flow), /窗口类型|线程主题/);
});
test('handwritten existing name and names matching UI sentinel still resolve the backend line', async t => {
  const row = openingRow(); row.threads.push({ name: 'new', project: 'project' });
  const h = openingFixture({ row, sides: [{ thread: '已有主线', id: 'side', collected: false }] }); t.after(() => h.flow.dispose()); await h.flow.connect(); side(h.flow);
  h.flow.opening.set('topicMode', 'existing'); h.flow.opening.set('topicChoice', 'thread:new'); assert.equal(h.flow.opening.topic(), 'new'); assert.equal(h.flow.opening.newTopic(), false);
  newTopic(h.flow); h.flow.opening.set('topic', ' 已有主线 '); h.flow.opening.set('topicProject', ''); await openingFlush(); assert.equal(h.flow.canNext(), true); assert.equal(h.flow.opening.existing().id, 'side');
});
test('failed reads do not silently downgrade; project 404 is not legacy either', async t => {
  for (const missingProject of [false, true]) {
    const h = openingFixture({ readOptions: missingProject ? undefined : async () => { throw Object.assign(Error('offline'), { status: 500 }); } }); t.after(() => h.flow.dispose());
    if (missingProject) { const api = h.client.api; h.client.api = (route, options) => route === '/api/projects?archived=all' ? Promise.reject(Object.assign(Error('project missing'), { status: 404 })) : api(route, options); }
    await h.flow.connect(); assert.equal(h.flow.canNext(), false); assert.match(markup(h.flow), /读不到开窗选项/); assert.doesNotMatch(markup(h.flow), /这台后台太旧/);
  }
});
for (const leave of ['workspace', 'window', 'close', 'device']) test(`late option response ignored after ${leave}`, async t => {
  const gate = openingDeferred(); const h = openingFixture({ readOptions: () => gate.promise }); t.after(() => h.flow.dispose());
  const pending = h.flow.connect(); assert.equal(h.flow.canNext(), false);
  if (leave === 'workspace') h.flow.chooseWorkspace('locked');
  if (leave === 'window') h.flow.chooseWindow('main');
  if (leave === 'close') h.flow.dispose();
  if (leave === 'device') h.disconnect();
  gate.resolve({ workspaces: [openingRow()] }); await pending;
  assert.equal(h.flow.state.openingOptions, null); assert.equal(h.requests.some(row => row.route === '/api/projects?archived=all'), false);
});
test('remote options use selected client and never local preload', async t => {
  const h = openingFixture({ kind: 'ssh' }); t.after(() => h.flow.dispose()); await h.flow.connect();
  assert.equal(h.client.device().kind, 'ssh'); assert.equal(optionsReads(h).length, 1); assert.equal(h.flow.state.openingStatus, 'ready');
});
for (const route of ['/api/window-open-options', '/api/projects?archived=all']) {
  test(`ready device revision during ${route} ends reading and offers explicit retry`, async t => {
    const h = await openingDeviceFixture(route); t.after(() => h.dispose());
    const pending = h.flow.connect(); await h.entered; h.flow.setDisplayName('保留名字');
    assert.equal(h.flow.state.openingStatus, 'loading'); h.rename();
    assert.equal(h.client.device().state, 'ready'); assert.equal(h.client.revision(), 1);
    assert.equal(h.flow.state.openingStatus, 'failed'); assert.match(markup(h.flow), /读不到开窗选项|重读开窗选项/);
    assert.equal(h.flow.canNext(), false); assert.equal(h.flow.state.workspaceId, 'desk'); assert.equal(h.flow.state.displayName, '保留名字');
    h.release(); await pending; await h.flow.chooseWindow('');
    assert.equal(h.flow.state.openingStatus, 'failed'); assert.equal(h.flow.state.openingOptions, null); assert.deepEqual(h.flow.state.openingProjects, []);
    assert.equal(h.requests.filter(value => value === '/api/window-open-options').length, 1);
    await h.flow.opening.retry();
    assert.equal(h.flow.state.openingStatus, 'ready'); assert.equal(h.flow.state.topicProject, 'project'); assert.equal(h.flow.canNext(), true);
    assert.equal(h.requests.filter(value => value === '/api/window-open-options').length, 2);
  });
  test(`ready device retry before stale ${route} settles cannot be overwritten`, async t => {
    const h = await openingDeviceFixture(route); t.after(() => h.dispose());
    const pending = h.flow.connect(); await h.entered; h.rename(); await h.flow.opening.retry();
    assert.equal(h.flow.state.openingStatus, 'ready'); assert.equal(h.flow.state.topicProject, 'project');
    h.release(); await pending;
    assert.equal(h.flow.state.openingStatus, 'ready'); assert.equal(h.flow.state.topicProject, 'project'); assert.deepEqual(h.flow.state.openingProjects.map(row => row.id), ['project']);
    assert.equal(h.requests.filter(value => value === '/api/window-open-options').length, 2);
  });
  test(`stable real device during ${route} completes with one read`, async t => {
    const h = await openingDeviceFixture(route); t.after(() => h.dispose());
    const pending = h.flow.connect(); await h.entered; h.release(); await pending; await h.flow.chooseWindow('');
    assert.equal(h.client.revision(), 0); assert.equal(h.flow.state.openingStatus, 'ready'); assert.equal(h.flow.state.topicProject, 'stale-project'); assert.equal(h.flow.canNext(), true);
    assert.equal(h.requests.filter(value => value === '/api/window-open-options').length, 1); assert.equal(h.requests.filter(value => value === '/api/projects?archived=all').length, 1);
  });
}
test('C-001 wiring has one resume owner and uses existing completion navigation', () => {
  const read = name => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8');
  assert.match(read('main.jsx'), /<LoginDialog [^\n]*onResumeSideWindow=\{crew\.resumeSideWindow\}/);
  assert.match(read('LoginDialog.jsx'), /onRemoved, onWarning, onResumeSideWindow,/);
  assert.match(read('LoginFlow.js'), /new LoginWindowOpening\(this, onResumeSideWindow\)/);
  for (const name of ['LoginDialog.jsx', 'LoginFlow.js', 'LoginWindowOpening.js']) assert.doesNotMatch(read(name), /\/api\/side-windows|useCrew\s*\(/);
  assert.match(read('LoginWindowOpening.js'), /await this\.onResumeSideWindow\(target\.id\)/);
  assert.match(read('main.jsx'), /onCompleted=\{id => \{ crew\.refreshCrew\(\); login\.close\(\); setTab\('workspace'\); choose\(id\); \}\}/);
});

test('new entry omits existing windows and redundant new-window radio', async t => {
  const h = openingFixture(); t.after(() => h.flow.dispose()); await h.flow.connect();
  h.flow.setWindows({ main: { displayName: '只能在设置换模型的窗口', runner: 'claude', model: 'sample-model', launchReady: true } });
  const html = markup(h.flow);
  assert.doesNotMatch(html, /只能在设置换模型的窗口|选择窗口|在这个工作区再开一只鼠|· 更换模型/);
  assert.match(html, /aria-label="窗口类型"/); assert.equal(h.flow.state.windowId, '');
});

test('topic modes show exclusive fields and preserve both drafts and payloads', async t => {
  const h = openingFixture(); t.after(() => h.flow.dispose()); await h.flow.connect(); side(h.flow);
  const { flow } = h; assert.equal(flow.state.topicMode, 'new');
  assert.match(markup(flow), /id="login-new-topic"/); assert.match(markup(flow), /id="login-topic-project"/);
  assert.doesNotMatch(markup(flow), /id="login-topic-filter"|id="login-topic-choice"/);
  flow.opening.set('topic', ' 留下的新主题 '); flow.opening.set('topicProject', 'project');
  await existing(flow); flow.opening.set('topicFilter', '样张');
  assert.match(markup(flow), /id="login-topic-filter"/); assert.match(markup(flow), /id="login-topic-choice"/);
  assert.doesNotMatch(markup(flow), /id="login-new-topic"|id="login-topic-project"|已选最近用的项目/);
  assert.deepEqual(flow.opening.payload(), { topic: '已有主线' });
  flow.opening.set('topicMode', 'new');
  assert.equal(flow.state.topic, ' 留下的新主题 '); assert.equal(flow.state.topicProject, 'project');
  assert.deepEqual(flow.opening.payload(), { topic: '留下的新主题', project: 'project' });
  flow.opening.set('topicMode', 'existing');
  assert.equal(flow.state.topicChoice, 'thread:已有主线'); assert.equal(flow.state.topicFilter, '样张');
  assert.deepEqual(flow.opening.payload(), { topic: '已有主线' });
});

test('existing mode is disabled with no selectable threads but new topic still works', async t => {
  const row = openingRow(); row.threads = [];
  const h = openingFixture({ row }); t.after(() => h.flow.dispose()); await h.flow.connect(); side(h.flow);
  assert.match(markup(h.flow), /<button[^>]*disabled=""[^>]*>选择已有线程<\/button>/);
  h.flow.opening.set('topicMode', 'existing'); assert.equal(h.flow.state.topicMode, 'new');
  newTopic(h.flow); assert.equal(h.flow.canNext(), true);
});

test('existing topic filter shrinks list by name or project and keeps the selection', async t => {
  const row = openingRow(); row.threads.push({ name: '另一条线', project: 'another' });
  const h = openingFixture({ row, projects: [{ id: 'project', name: '样张项目' }, { id: 'another', name: '另一个项目' }] });
  t.after(() => h.flow.dispose()); await h.flow.connect(); side(h.flow); h.flow.opening.set('topicMode', 'existing');
  h.flow.opening.set('topicFilter', '样张项目'); assert.match(markup(h.flow), /value="thread:已有主线"/); assert.doesNotMatch(markup(h.flow), /value="thread:另一条线"/);
  h.flow.opening.set('topicFilter', '另一条'); assert.match(markup(h.flow), /value="thread:另一条线"/); assert.doesNotMatch(markup(h.flow), /value="thread:已有主线"/);
  h.flow.opening.set('topicChoice', 'thread:另一条线'); h.flow.opening.set('topicFilter', '不存在');
  assert.match(markup(h.flow), /value="thread:另一条线"/); assert.equal(h.flow.opening.topic(), '另一条线');
});

for (const [main, sideAllowed] of [[false, true], [true, false], [false, false]]) test(`only selected opening problem survives main=${main} side=${sideAllowed}`, async t => {
  const row = openingRow(); row.canOpen = { main: { ok: main, error: '主窗暂时不能开' }, side: { ok: sideAllowed, error: '副窗暂时不能开' } };
  const h = openingFixture({ row }); t.after(() => h.flow.dispose()); await h.flow.connect();
  const html = markup(h.flow); assert.doesNotMatch(html, /主窗：|副窗：/);
  assert.equal(html.includes('主窗暂时不能开'), false);
  assert.equal(html.includes('副窗暂时不能开'), !main && !sideAllowed);
  if (!main && !sideAllowed) assert.equal(h.flow.canNext(), false);
  else { if (!main) newTopic(h.flow); assert.equal(h.flow.canNext(), true); }
});

test('replacement entry preselects step one and sends only original window target', async t => {
  const h = openingFixture({ windowId: 'main' }); t.after(() => h.flow.dispose()); await h.flow.connect();
  assert.equal(h.flow.state.step, 1); assert.equal(h.flow.state.windowId, 'main');
  assert.doesNotMatch(markup(h.flow), /主题来源|id="login-topic-filter"/);
  h.flow.chooseConnection('account'); await h.flow.next(); h.flow.chooseAccountProvider('claude'); await h.flow.next();
  assert.match(markup(h.flow), /将更换 样鼠 的模型/); await h.flow.start();
  assert.equal(starts(h)[0].body.windowId, 'main'); assert.equal(Object.hasOwn(starts(h)[0].body, 'topic'), false); assert.equal(optionsReads(h).length, 0);
});

test('replacement back to step zero identifies the original window', async t => {
  const h = openingFixture({ windowId: 'main' }); t.after(() => h.flow.dispose()); await h.flow.connect();
  h.flow.back(); assert.equal(h.flow.state.step, 0); assert.equal(h.flow.state.windowId, 'main');
  assert.match(markup(h.flow), /给 样鼠 更换模型/);
  await h.flow.next(); assert.equal(h.flow.state.step, 1); assert.equal(h.flow.state.windowId, 'main');
});

for (const [saved, parent, mainWindow, expected] of [[undefined, 'never', 'main', 'never'], ['ask', 'never', 'main', 'ask'], ['never', 'ask', 'main', 'never'], [undefined, 'ask', 'main', 'ask'], [undefined, undefined, 'main', 'ask'], [undefined, 'never', null, 'ask'], [undefined, 'never', 'missing', 'ask']]) {
  test(`workspace default opening permissions saved=${saved} parent=${parent} main=${mainWindow}`, async t => {
    const row = openingRow(); row.mainWindow = mainWindow;
    const h = openingFixture({ row }); t.after(() => h.flow.dispose()); await h.flow.connect();
    const { flow } = h;
    flow.setWorkspaces(openingWorkspaces.map(space => space.id === 'desk' ? { ...space, brain: { runner: 'claude', provider: 'claude', model: 'sonnet', effort: 'high', ...(saved ? { permissions: saved } : {}) } } : space));
    flow.setWindows({ main: { ...flow.state.windows.main, permissions: parent }, unrelated: { permissions: 'never' } });
    newTopic(flow); await flow.next(); assert.equal(flow.state.workspaceModel, true);
    await flow.next(); assert.equal(flow.state.step, 3); assert.equal(flow.state.permissions, expected);
    const html = markup(flow), permissions = html.match(/<select[^>]*id="login-permissions"[^>]*>/)?.[0];
    assert.ok(permissions); assert.doesNotMatch(permissions, /disabled/);
    assert.match(html.match(/<select[^>]*id="login-effort"[^>]*>/)?.[0] || '', /disabled=""/);
    assert.match(html, new RegExp(`<option value="${expected}" selected="">`));
    await flow.start(); assert.equal(starts(h)[0].body.permissions, expected);
    h.emit({ type: 'login_error', message: 'Synthetic retry' });
    const changed = expected === 'never' ? 'ask' : 'never'; flow.setLaunch('permissions', changed);
    await flow.start(); assert.equal(starts(h)[1].body.permissions, changed);
    assert.equal(starts(h)[1].body.topic, '新主线'); assert.equal(starts(h)[1].body.effort, 'high');
  });
}

test('new entry title only mentions workspace while replacement titles stay unchanged', async t => {
  const fresh = openingFixture(), replacement = openingFixture({ windowId: 'main' });
  t.after(() => { fresh.flow.dispose(); replacement.flow.dispose(); });
  await fresh.flow.connect(); await replacement.flow.connect();
  assert.match(markup(fresh.flow), /<h2 id="login-title">选择工作区<\/h2>/);
  assert.match(markup(replacement.flow), /<h2 id="login-title">选怎么连<\/h2>/);
  replacement.flow.back();
  assert.match(markup(replacement.flow), /<h2 id="login-title">选择工作区和窗口<\/h2>/);
});
