import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { load, mounted, nodes, text, plain, flush } from './board-test-harness.mjs';
import { threadCounts, threadReads } from './thread-reads-fake.mjs';

const candidate = { name: 'demo', repo: '/fixture/demo', dirs: ['/fixture/demo', '/fixture/worktree'], sources: ['claude-code', 'codex', 'workspace'], lastActiveAt: null };
const discovery = { mode: 'local', status: 'ok', consent: 'unasked', candidates: [candidate], skipped: [], busy: false, error: '', changeConsent() {}, retry() {} };
const failure = (message, status = 500, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const render = (file, props) => renderToStaticMarkup(React.createElement(load(`board/${file}`), props));
const button = (tree, label) => nodes(tree).find(node => node.type === 'button' && text(node) === label);
const component = (tree, name) => nodes(tree).find(node => node.type?.name === name);
const change = (h, label, value) => h.node(node => node.type === 'input' && node.props['aria-label'] === label).props.onChange({ target: { value } });
const submit = h => h.node(node => node.type === 'form').props.onSubmit({ preventDefault() {} });
const pending = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

test('C-002 candidate paths shorten only the reporting home at a path boundary, with raw fallback for old backends', () => {
  const { projectPath } = load('board/board-data.js', '*');
  for (const [value, expected] of [['/remote/home', '~'], ['/remote/home/repo', '~/repo'], ['/remote/home2/repo', '/remote/home2/repo'], ['/local/home/repo', '/local/home/repo']]) {
    assert.equal(projectPath(value, '/remote/home'), expected);
  }
  assert.equal(projectPath('/remote/home/repo'), '/remote/home/repo');
  const html = render('ProjectCandidateCard.jsx', { candidate: { ...candidate, repo: '/remote/home/repo' }, workspaces: [], homeDir: '/remote/home', onAdd() {} });
  assert.match(html, /~\/repo/);
});

for (const consent of ['unasked', 'yes', 'no']) test(`discovery consent strip appears only for unasked: ${consent}`, () => {
  const html = render('ProjectDiscoveryConsent.jsx', { discovery: { ...discovery, consent } });
  assert.equal(html.includes('要不要看看'), consent === 'unasked');
  if (consent === 'unasked') assert.match(html, /只看文件夹名，不看聊天/);
});

test('consent buttons send both answers and settings can reopen discovery', async () => {
  const writes = [];
  const state = { ...discovery, changeConsent: value => writes.push(value) };
  const strip = load('board/ProjectDiscoveryConsent.jsx')({ discovery: state });
  button(strip, '看看').props.onClick(); button(strip, '先不用').props.onClick();
  const settings = load('board/ProjectDiscoverySettings.jsx')({ discovery: { ...state, consent: 'no' } });
  const input = nodes(settings).find(node => node.type === 'input');
  assert.equal(input.props.checked, false);
  input.props.onChange({ target: { checked: true } });
  assert.deepEqual(writes, [true, false, true]);
  assert.equal(render('ProjectDiscoverySettings.jsx', { discovery: { ...state, mode: 'readonly' } }), '');
});

test('discovery hook writes consent then rereads authoritative candidates, ignores prewrite late data and never overlaps scans', async t => {
  const slow = pending(), fresh = pending(), calls = [], timers = [];
  let count = 0, consent = 'unasked';
  const api = async (route, options) => {
    calls.push([route, options]);
    if (options?.method === 'PUT') { consent = options.body.allow ? 'yes' : 'no'; return { consent }; }
    count++;
    if (count === 2) return slow.promise;
    if (count === 3) return fresh.promise;
    return { consent, candidates: consent === 'yes' ? [candidate] : [], skipped: [] };
  };
  const hook = hookHarness(api, timers);
  t.after(hook.close);
  hook.render(); await flush();
  assert.equal(hook.render().consent, 'unasked');
  hook.render().retry(); hook.render(); await flush();
  hook.render().retry(); hook.render(); await flush();
  assert.equal(count, 2);
  await hook.render().changeConsent(true);
  hook.render(); await flush();
  assert.equal(count, 2, 'postwrite scan waits for the old scan to settle');
  slow.resolve({ consent: 'no', candidates: [], skipped: [] }); await flush();
  assert.equal(count, 3);
  assert.equal(hook.render().consent, 'unasked', 'late prewrite no must not land while the fresh scan is pending');
  fresh.resolve({ consent: 'yes', candidates: [candidate], skipped: [] }); await flush();
  assert.equal(hook.render().consent, 'yes');
  assert.deepEqual(plain(calls.find(([, options]) => options?.method === 'PUT')), ['/api/projects/discovery-consent', { method: 'PUT', body: { allow: true } }]);
});

test('failed consent writes remain visible after reread, repeated clicks stay locked, and later success clears the error', async t => {
  const gate = pending(), timers = []; let writes = 0, broken = true;
  const api = async (_route, options) => {
    if (!options) return { consent: broken ? 'unasked' : 'yes', candidates: [], skipped: [] };
    writes++;
    await gate.promise;
    if (broken) throw failure('保存失败');
    return { consent: 'yes' };
  };
  const h = hookHarness(api, timers); t.after(h.close);
  h.render(); await flush();
  const first = h.render().changeConsent(true);
  await h.render().changeConsent(true);
  assert.equal(writes, 1);
  gate.resolve(); await first;
  h.render(); await flush();
  assert.equal(h.render().error, '保存失败');
  h.render().retry(); h.render(); await flush();
  assert.equal(h.render().error, '保存失败');
  broken = false; await h.render().changeConsent(true); h.render(); await flush();
  assert.equal(h.render().error, ''); assert.equal(h.render().consent, 'yes');
});

async function settleHook(h, next) {
  h.render(next);
  for (let i = 0; i < 5; i++) { await flush(); h.render(); }
  return h.render();
}

for (const trigger of ['registry', 'retry', 'revision']) for (const broken of [false, true]) test(`pending consent ${broken ? 'failure' : 'success'} survives ${trigger} refresh and releases busy`, async t => {
  const gate = pending(); let scans = 0, writes = 0, consent = 'unasked';
  const api = async (_route, options) => {
    if (!options) { scans++; return { consent, candidates: [], skipped: [] }; }
    writes++; await gate.promise;
    if (broken) throw failure('保存失败');
    consent = 'yes'; return { consent };
  };
  const h = hookHarness(api, []); t.after(h.close);
  await settleHook(h, { projects: [{ id: 'a', repos: ['/fixture/a'] }] });
  const writing = h.render().changeConsent(true);
  await settleHook(h);
  if (trigger === 'retry') h.render().retry();
  const next = trigger === 'registry' ? { projects: [{ id: 'a', repos: ['/fixture/a'] }, { id: 'b', repos: ['/fixture/b'] }] } : trigger === 'revision' ? { revision: 1 } : {};
  await settleHook(h, next);
  assert.equal(scans, 1, 'do not scan while the permission write is pending');
  assert.equal(h.render().busy, true);
  await h.render().changeConsent(false); assert.equal(writes, 1, 'refresh must not release the write lock');
  gate.resolve(); await writing;
  const state = await settleHook(h);
  assert.deepEqual({ scans, busy: state.busy, consent: state.consent, error: state.error }, { scans: 2, busy: false, consent: broken ? 'unasked' : 'yes', error: broken ? '保存失败' : '' });
});

for (const readFails of [false, true]) test(`leaving and reentering during permission write waits, rejects the old write error, readFails=${readFails}`, async t => {
  const gate = pending(); let scans = 0;
  const api = async (_route, options) => {
    if (options) { await gate.promise; throw failure('旧页写失败'); }
    scans++;
    if (scans > 1 && readFails) throw failure('读取失败');
    return { consent: 'unasked', candidates: [], skipped: [] };
  };
  const h = hookHarness(api, []); t.after(h.close);
  await settleHook(h);
  const writing = h.render().changeConsent(true);
  await settleHook(h, { active: false });
  await settleHook(h, { active: true });
  assert.equal(scans, 1);
  gate.resolve(); await writing;
  const state = await settleHook(h);
  assert.equal(scans, 2);
  assert.equal(state.busy, false);
  assert.equal(state.error, '');
  assert.equal(state.status, readFails ? 'failed' : 'ok');
});

function hookHarness(api, timers) {
  const slots = []; let cursor = 0, effects = [], props = { active: true, revision: 0, projects: [], registryMode: 'local' };
  const hooks = { ...React,
    useRef(value) { const index = cursor++; return slots[index] ||= { current: value }; },
    useState(value) { const index = cursor++; if (!(index in slots)) slots[index] = value; return [slots[index], next => { slots[index] = typeof next === 'function' ? next(slots[index]) : next; }]; },
    useEffect(fn, deps) {
      const index = cursor++, previous = slots[index];
      if (!previous || deps.some((dep, at) => !Object.is(dep, previous.deps[at]))) {
        slots[index] = { deps };
        effects.push(() => { previous?.cleanup?.(); slots[index].cleanup = fn(); });
      }
    },
  };
  const hook = load('board/useProjectDiscovery.js', 'default', hooks, { setInterval: fn => { timers.push(fn); return timers.length; } });
  return { render(next) { props = { ...props, ...next }; cursor = 0; effects = []; const result = hook(api, props.active, props.revision, props.projects, props.registryMode); effects.forEach(fn => fn()); return result; }, close() { slots.forEach(slot => slot?.cleanup?.()); } };
}

function boardHarness(api) {
  let serial = 0;
  const timers = new Map();
  const h = mounted('board/BoardPage.jsx', { api, orders: [], workspaces: [], route: { layer: 'projects' }, queued: [], onRoute() {}, onNotice() {}, isLocal: true, bridge: {} }, 'default', {
    setInterval(fn, ms) { const id = ++serial; timers.set(id, { fn, ms }); return id; },
    clearInterval(id) { timers.delete(id); },
  });
  async function settle(next) { h.render(next); for (let i = 0; i < 5; i++) { await flush(); h.render(); } }
  return { ...h, settle, async tick() { for (const { fn, ms } of [...timers.values()]) { assert.equal(ms, 10000); fn(); } await settle(); } };
}

function registryApi() {
  const fixture = { projects: [{ id: 'a', name: '项目甲', repos: ['/fixture/a'], archived: false }], scans: 0, reads: 0 };
  fixture.api = async route => {
    if (route === '/api/projects/candidates') { fixture.scans++; return { ...discovery, consent: 'yes' }; }
    if (route.startsWith('/api/projects')) { fixture.reads++; return plain(route.includes('archived=all') ? fixture.projects : fixture.projects.filter(p => !p.archived)); }
    if (route === '/api/asks') return { asks: [] };
    const read = threadReads({ threads: [], maps: Object.fromEntries(fixture.projects.map(project => [project.id, { items: [] }])) }, route);
    if (read !== undefined) return read;
    throw new Error(route);
  };
  return fixture;
}

for (const archived of [false, true]) test(`enter once and stay ten minutes: same registry never rescans, including first full registry with archived=${archived}`, async t => {
  const fixture = registryApi();
  if (archived) fixture.projects.push({ id: 'old', name: '归档项目', repos: ['/fixture/old'], archived: true });
  const h = boardHarness(fixture.api); t.after(h.close);
  await h.settle();
  assert.equal(fixture.scans, 1, 'unknown to local must not scan again');
  const before = fixture.reads;
  for (let i = 0; i < 60; i++) await h.tick();
  assert.equal(fixture.reads, before + 60, 'the board still polls its registry');
  assert.equal(fixture.scans, 1, 'same registry is not a scan trigger');
});

test('registry additions, archive, restore, repo changes and removal rescan once each; order and names do not', async t => {
  const fixture = registryApi(), h = boardHarness(fixture.api); t.after(h.close);
  await h.settle(); assert.equal(fixture.scans, 1);
  fixture.projects.push({ id: 'b', name: '项目乙', repos: ['/fixture/b', '/fixture/b2'], archived: false });
  await h.tick(); assert.equal(fixture.scans, 2, 'new repository project');
  fixture.projects[0].archived = true;
  await h.tick(); assert.equal(fixture.scans, 3, 'archived project');
  await h.tick(); assert.equal(fixture.scans, 3, 'unchanged registry');
  fixture.projects[0].archived = false;
  await h.tick(); assert.equal(fixture.scans, 4, 'restored project');
  fixture.projects[0].repos = ['/fixture/moved'];
  await h.tick(); assert.equal(fixture.scans, 5, 'repository moved');
  fixture.projects[1].repos.reverse(); fixture.projects.reverse(); fixture.projects[0].name = '只改名';
  await h.tick(); assert.equal(fixture.scans, 5, 'same semantic registry');
  fixture.projects.pop();
  await h.tick(); assert.equal(fixture.scans, 6, 'removed project');
});

test('registry archive without an earlier addition also triggers a new scan', async t => {
  const fixture = registryApi(), h = boardHarness(fixture.api); t.after(h.close);
  await h.settle(); assert.equal(fixture.scans, 1);
  fixture.projects[0].archived = true;
  await h.tick(); assert.equal(fixture.scans, 2, 'archive is an independent trigger');
});

test('project to settings to ungrouped stays in one group; map and return enters again', async t => {
  const fixture = registryApi(), h = boardHarness(fixture.api); t.after(h.close);
  await h.settle();
  await h.settle({ route: { layer: 'settings' } }); assert.equal(fixture.scans, 1);
  await h.settle({ route: { layer: 'ungrouped' } }); assert.equal(fixture.scans, 1);
  await h.settle({ route: { layer: 'map', project: 'a' } }); assert.equal(fixture.scans, 1);
  await h.settle({ route: { layer: 'projects' } }); assert.equal(fixture.scans, 2);
});

test('successful page write revision rescans even when repository signature stays unchanged', async t => {
  let scans = 0;
  const h = hookHarness(async () => { scans++; return discovery; }, []); t.after(h.close);
  h.render(); await flush();
  h.render({ revision: 1 }); await flush();
  assert.equal(scans, 2);
  h.render({ revision: 1 }); await flush();
  assert.equal(scans, 2);
});

test('leaving during a scan rejects its late reply; reentry reads again', async t => {
  const slow = pending(); let count = 0;
  const api = async () => { count++; return count === 1 ? slow.promise : { consent: 'yes', candidates: [candidate] }; };
  const h = hookHarness(api, []); t.after(h.close);
  h.render(); h.render({ active: false });
  slow.resolve({ consent: 'no', candidates: [] }); await flush();
  assert.equal(h.render().mode, 'unknown');
  h.render({ active: true }); await flush();
  assert.equal(h.render().consent, 'yes'); assert.equal(count, 2);
});

test('candidate cards preserve backend order, sources, worktrees, nullable activity, and collapse after projects exist', t => {
  const h = mounted('board/ProjectCandidates.jsx', { discovery, hasProjects: true, workspaces: [], onAdd() {} });
  t.after(h.close);
  let tree = h.render();
  assert.match(text(tree), /还有 1 个像是项目的/);
  assert.equal(component(tree, 'ProjectCandidateCard'), undefined);
  button(tree, '还有 1 个像是项目的 ▸').props.onClick();
  tree = h.render();
  assert.equal(component(tree, 'ProjectCandidateCard').props.candidate, candidate);
  const html = render('ProjectCandidateCard.jsx', { candidate, workspaces: [{ id: 'desk', displayName: '甲', workDir: '/fixture/demo' }], onAdd() {} });
  assert.match(html, /甲的工作区在这里/);
  assert.match(html, /Claude Code、Codex 在这干过/);
  assert.match(html, /还有 1 棵工作树/);
  assert.doesNotMatch(html, /最近/);
  assert.match(render('ProjectCandidates.jsx', { discovery: { ...discovery, candidates: [] }, hasProjects: false, workspaces: [], onAdd() {} }), /这次没有找到新的候选/);
  const multi = render('ProjectCandidates.jsx', { discovery: { ...discovery, candidates: [candidate, { ...candidate, name: 'second', repo: '/fixture/second' }] }, hasProjects: false, workspaces: [], onAdd() {} });
  assert.ok(multi.indexOf('demo') < multi.indexOf('second'));
});

test('every skipped category is rendered as the contract text; too-long stays silent and failures keep retry', () => {
  const cases = [
    ['claude-code', 'unreadable', 'Claude Code的记录这次没读成'], ['codex', 'unreadable', 'Codex的记录这次没读成'],
    ['claude-code', 'denied', '系统没让读Claude Code的记录'], ['codex', 'denied', '系统没让读Codex的记录'],
    ['codex', 'timeout', 'Codex那边读得太慢'], ['claude-code', 'timeout', 'Claude Code那边读得太慢'],
    ['git', 'no-git', '这台电脑上没找到 git'], ['git', 'timeout', '有几个文件夹认仓库超时了'],
    ['registry', 'machine-unreadable', '这台电脑的编号读不出来'], ['workspace', 'denied', '有几个工作区的文件夹读不了'],
    ['workspace', 'timeout', '有几个工作区的文件夹读不了'],
  ];
  for (const [source, reason, message] of cases) {
    const html = render('ProjectCandidates.jsx', { discovery: { ...discovery, skipped: [{ source, reason }] }, hasProjects: false, workspaces: [], onAdd() {} });
    assert.ok(html.includes(message), `${source}/${reason}`);
    assert.ok(html.includes('demo'));
  }
  const { projectSkippedMessage } = load('board/board-api-error.js', '*');
  assert.equal(projectSkippedMessage({ source: 'codex', reason: 'too-long' }), '');
  let retried = 0;
  const failed = mounted('board/ProjectCandidates.jsx', { discovery: { ...discovery, status: 'failed', retry: () => retried++ }, hasProjects: true });
  button(failed.render(), '重试').props.onClick(); assert.equal(retried, 1); failed.close();
});

test('create dialog debounces suggestions, preserves manual prefix and form on collision, applies suggestion, and sends one POST', async t => {
  const calls = [], timers = new Map(); let timerId = 0, collision = true;
  const saved = [], inflight = pending();
  const api = async (route, options) => {
    calls.push([route, options]);
    if (route.startsWith('/api/projects/prefix-suggestion')) return { prefix: 'PJ' };
    if (collision) throw failure('prefix_taken', 409, { suggestion: 'PJA' });
    return inflight.promise;
  };
  const h = mounted('board/ProjectCreateDialog.jsx', { api, initial: candidate, projects: [{ name: '已有', prefix: 'XX' }], onClose() {}, onCreated: value => saved.push(value) }, 'default', {
    setTimeout: fn => { const id = ++timerId; timers.set(id, fn); return id; }, clearTimeout: id => timers.delete(id),
  });
  t.after(h.close);
  h.render();
  change(h, '名字', '中文项目'); h.render();
  assert.equal(timers.size, 1);
  await [...timers.values()][0](); await flush();
  assert.equal(h.node(node => node.props['aria-label'] === '单号前缀').props.value, 'PJ');
  change(h, '单号前缀', 'XX'); change(h, '名字', '另一个名字'); h.render();
  await [...timers.values()].at(-1)();
  assert.equal(h.node(node => node.props['aria-label'] === '单号前缀').props.value, 'XX');
  await submit(h);
  const prefixError = component(h.render(), 'ProjectPrefixError');
  const errorTree = load('board/ProjectPrefixError.jsx')(prefixError.props);
  assert.match(text(errorTree), /XX 已经被「已有」用了/);
  button(errorTree, 'PJA').props.onClick();
  assert.equal(h.node(node => node.props['aria-label'] === '单号前缀').props.value, 'PJA');
  collision = false;
  const submitFromForm = h.node(node => node.type === 'form').props.onSubmit;
  const event = { preventDefault() {} };
  const first = submitFromForm(event); const second = submitFromForm(event);
  assert.equal(calls.filter(([, options]) => options?.method === 'POST').length, 2);
  assert.deepEqual(saved, [], 'only the successful receipt reaches the parent');
  inflight.resolve({ name: '另一个名字', folder: 'sanitized-folder' }); await first; await second;
  assert.equal(saved[0].folder, 'sanitized-folder');
  assert.deepEqual(plain(calls.at(-1)[1].body), { name: '另一个名字', prefix: 'PJA', repo: '/fixture/demo' });
});

for (const initial of [{ name: '' }, candidate, { name: 'folder', repo: '/fixture/folder' }]) test(`one create form accepts empty/candidate/directory entry: ${initial.repo || 'empty'}`, () => {
  const html = render('ProjectCreateDialog.jsx', { api() {}, initial, projects: [], onClose() {}, onCreated() {} });
  assert.equal(html.includes('代码仓库'), !!initial.repo);
  assert.match(html, /还会建一个放文档的文件夹/);
  assert.doesNotMatch(html, /mousecrew\/projects/);
});

test('local picker and multi-folder drop share create input; remote and readonly never use native paths', async t => {
  const adds = [], notices = [], calls = [];
  const bridge = { pickProjectDirectory: async () => { calls.push('pick'); return { ok: true, value: '/fixture/folder' }; }, getProjectDropPath: async file => { calls.push(file); return { ok: true, value: '/fixture/drop' }; } };
  const api = async route => {
    const repo = decodeURIComponent(route.split('?root=')[1]);
    return { rootIsRepo: true, candidates: [{ ...candidate, name: repo.split('/').at(-1), repo }] };
  };
  const h = mounted('board/ProjectDropZone.jsx', { api, active: true, isLocal: true, bridge, canCreate: true, canManage: true, showControls: true, onAdd: value => adds.push(value), onNotice: message => notices.push(message) }, 'default', { AbortController });
  t.after(h.close);
  await button(h.render(), '从文件夹添加…').props.onClick();
  assert.deepEqual(plain(adds[0]), { ...candidate, name: 'folder', repo: '/fixture/folder' });
  assert.equal(component(h.render(), 'ProjectFolderScanDialog'), undefined);
  const file = {}, event = { preventDefault() {}, dataTransfer: { files: [file, {}] } };
  h.render().props.onDrop(event); await flush();
  assert.equal(calls.at(-1), file); assert.deepEqual(notices, ['一次加一个']);
  assert.equal(adds.at(-1).repo, '/fixture/drop');
  let remote = h.render({ isLocal: false });
  assert.equal(button(remote, '从文件夹添加…'), undefined);
  assert.ok(button(remote, '新建一个空项目'));
  const before = calls.length; remote.props.onDrop(event); await flush(); assert.equal(calls.length, before);
  const readonly = h.render({ isLocal: true, canCreate: false, canManage: false });
  assert.equal(button(readonly, '新建一个空项目'), undefined); readonly.props.onDrop(event); await flush(); assert.equal(calls.length, before);
  // 她那版：能建、不能管——新建照出，从文件夹添加、拖放、扫盘都不出，拖进来什么也不做。
  const selfUse = h.render({ isLocal: true, canCreate: true, canManage: false });
  assert.ok(button(selfUse, '新建一个空项目'));
  assert.equal(button(selfUse, '从文件夹添加…'), undefined);
  assert.equal(component(selfUse, 'ProjectFolderScanDialog'), undefined);
  selfUse.props.onDrop(event); await flush(); assert.equal(calls.length, before);
});

const scanResult = (overrides = {}) => ({ root: '/fixture/parent', rootIsRepo: false, candidates: [], attachedCount: 0, unreadableCount: 0, truncated: false, ...overrides });

function folderHarness(api, env = {}) {
  const adds = [], notices = [], paths = [];
  const bridge = {
    pickProjectDirectory: async () => ({ ok: true, value: '/fixture/parent #中文' }),
    getProjectDropPath: async file => { paths.push(file); return { ok: true, value: '/fixture/parent' }; },
  };
  const h = mounted('board/ProjectDropZone.jsx', { api, active: true, bridge, isLocal: true, canCreate: true, canManage: true, showControls: true, onAdd: value => adds.push(value), onNotice: value => notices.push(value) }, 'default', { AbortController, ...env });
  return { ...h, adds, notices, paths, bridge, pick: () => button(h.render(), '从文件夹添加…').props.onClick(), drop: () => h.render().props.onDrop({ preventDefault() {}, dataTransfer: { files: [{}] } }) };
}

test('folder scan encodes path, shows two existing cards and selects exactly the chosen candidate once', async t => {
  const candidates = [{ ...candidate, sources: [] }, { ...candidate, name: 'second', repo: '/fixture/second', sources: [] }], calls = [];
  const h = folderHarness(async (route, options) => { calls.push([route, options]); return scanResult({ candidates }); }); t.after(h.close);
  await h.pick();
  assert.equal(calls[0][0], '/api/projects/folder-scan?root=%2Ffixture%2Fparent%20%23%E4%B8%AD%E6%96%87');
  assert.ok(calls[0][1].signal instanceof AbortSignal);
  const dialog = component(h.render(), 'ProjectFolderScanDialog');
  const tree = load('board/ProjectFolderScanDialog.jsx')(dialog.props);
  assert.match(text(tree), /这个文件夹下面找到 2 个仓库/);
  const cards = nodes(tree).filter(node => node.type?.name === 'ProjectCandidateCard');
  assert.equal(cards.length, 2);
  button(load('board/ProjectCandidateCard.jsx')(cards[1].props), '加入').props.onClick();
  cards[1].props.onAdd(candidates[1]);
  assert.deepEqual(h.adds, [candidates[1]]);
  assert.equal(component(h.render(), 'ProjectFolderScanDialog'), undefined);
});

for (const [result, expected] of [
  [scanResult(), '往下三层没找到仓库'],
  [scanResult({ attachedCount: 2 }), '都加过了'],
  [scanResult({ rootIsRepo: true, attachedCount: 1 }), '都加过了'],
  [scanResult({ truncated: true }), '文件夹太多，只看了一部分'],
  [scanResult({ unreadableCount: 2 }), '有几个文件夹读不了'],
]) test(`folder scan empty and partial result: ${expected}, root=${result.rootIsRepo}`, async t => {
  const h = folderHarness(async () => result); t.after(h.close);
  await h.pick();
  const dialog = component(h.render(), 'ProjectFolderScanDialog');
  assert.ok(render('ProjectFolderScanDialog.jsx', dialog.props).includes(expected));
  assert.equal(h.adds.length, 0);
  dialog.props.onClose();
  assert.equal(component(h.render(), 'ProjectFolderScanDialog'), undefined);
  dialog.props.onAdd(candidate);
  assert.equal(h.adds.length, 0, 'closed result cannot add from a stale callback');
});

for (const rootIsRepo of [false, true]) test(`C-001 retained local app discards inactive scan, rootIsRepo=${rootIsRepo}`, async t => {
  const first = pending(), second = pending(), calls = [];
  const h = folderHarness((_route, options) => { calls.push(options); return calls.length === 1 ? first.promise : second.promise; }); t.after(h.close);
  const picking = h.pick(); await flush();
  h.render({ active: false });
  assert.equal(calls[0].signal.aborted, true);
  first.resolve(scanResult({ rootIsRepo, candidates: [candidate] })); await picking;
  assert.equal(component(h.render(), 'ProjectFolderScanDialog'), undefined);
  assert.equal(h.adds.length, 0); assert.equal(h.notices.length, 0);
  h.render({ active: true });
  assert.equal(component(h.render(), 'ProjectFolderScanDialog'), undefined);
  assert.equal(button(h.render(), '从文件夹添加…').props.disabled, false);
  const retry = h.pick(); await flush(); assert.equal(calls.length, 2);
  second.resolve(scanResult({ candidates: [candidate] })); await retry;
  assert.ok(component(h.render(), 'ProjectFolderScanDialog'));
});

test('C-001 return before old scan settles unlocks new work without reviving the old result or clearing its lock', async t => {
  const old = pending(), fresh = pending(); let calls = 0;
  const h = folderHarness(() => ++calls === 1 ? old.promise : fresh.promise); t.after(h.close);
  const picking = h.pick(); await flush();
  h.render({ active: false }); h.render({ active: true });
  assert.equal(button(h.render(), '从文件夹添加…').props.disabled, false);
  const retry = h.pick(); await flush(); assert.equal(calls, 2);
  old.resolve(scanResult({ rootIsRepo: true, candidates: [candidate] })); await picking;
  assert.equal(h.adds.length, 0); assert.equal(component(h.render(), 'ProjectFolderScanDialog'), undefined);
  assert.equal(button(h.render(), '正在找…').props.disabled, true);
  h.drop(); await flush(); assert.equal(calls, 2);
  fresh.resolve(scanResult({ candidates: [candidate] })); await retry;
  assert.ok(component(h.render(), 'ProjectFolderScanDialog'));
});

for (const change of [{ isLocal: false }, { canManage: false }, { showControls: false }, { api: async () => scanResult() }, { bridge: {} }, null]) {
  test(`late folder scan is discarded after context changes: ${JSON.stringify(change)}`, async t => {
    const gate = pending(), calls = [];
    const h = folderHarness((route, options) => { calls.push(options); return gate.promise; }); t.after(h.close);
    const picking = h.pick(); await flush();
    assert.equal(button(h.render(), '正在找…').props.disabled, true);
    h.drop(); await flush(); assert.equal(h.paths.length, 0, 'in-flight drop never reaches native path extraction');
    assert.equal(calls.length, 1);
    if (change) {
      h.render(change);
      h.render({ isLocal: true, canCreate: true, canManage: true, showControls: true, bridge: h.bridge });
    } else h.close();
    assert.equal(calls[0].signal.aborted, true);
    gate.resolve(scanResult({ candidates: [candidate] })); await picking;
    assert.equal(h.adds.length, 0); assert.equal(h.notices.length, 0);
    if (change) assert.equal(component(h.render(), 'ProjectFolderScanDialog'), undefined);
  });
}

test('late native picker cannot start a scan after leaving and returning', async t => {
  const gate = pending(); let scans = 0;
  const h = folderHarness(async () => { scans++; return scanResult(); }); t.after(h.close);
  h.bridge.pickProjectDirectory = () => gate.promise;
  const picking = h.pick();
  h.render({ showControls: false }); h.render({ showControls: true });
  gate.resolve({ ok: true, value: '/fixture/old' }); await picking;
  assert.equal(scans, 0); assert.equal(h.adds.length, 0);
});

test('scan error, timeout and missing git are readable notices; retry unlocks and timeout is cleared', async t => {
  const timers = new Map(); let serial = 0, mode = 'failure';
  const h = folderHarness(async (_route, { signal }) => {
    if (mode === 'failure') throw failure('secret raw backend /private/path');
    if (mode === 'timeout') return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('raw abort'))));
    return scanResult({ skipped: [{ source: 'git', reason: 'no-git' }] });
  }, { setTimeout(fn, ms) { assert.equal(ms, 25000); timers.set(++serial, fn); return serial; }, clearTimeout(id) { timers.delete(id); } });
  t.after(h.close);
  await h.pick(); assert.deepEqual(h.notices, ['没能查找仓库，请再试一次。']); assert.equal(timers.size, 0);
  mode = 'timeout'; const timeout = h.pick(); await flush(); [...timers.values()][0](); await timeout;
  assert.equal(h.notices[1], '没能查找仓库，请再试一次。'); assert.equal(timers.size, 0);
  mode = 'no-git'; await h.pick(); assert.match(h.notices[2], /没找到 git/);
  assert.equal(component(h.render(), 'ProjectFolderScanDialog'), undefined);
});

test('archive confirms before POST, restores from archived row, and field edits preserve single-field PATCH', async t => {
  const calls = [], project = { id: 'old', name: '旧项目', prefix: 'OLD' };
  const api = async (route, options) => { calls.push([route, plain(options)]); return project; };
  let refreshed = 0;
  const h = mounted('board/ProjectArchiveDialog.jsx', { api, project, onClose() {}, onSaved: () => refreshed++ });
  t.after(h.close);
  assert.match(text(h.render()), /归档以后它的线和单一起收起来/); assert.equal(calls.length, 0);
  await button(h.render(), '归档').props.onClick();
  assert.deepEqual(calls[0], ['/api/projects/old/archive', { method: 'POST', body: { archived: true } }]);
  const archived = mounted('board/ProjectArchives.jsx', { api, projects: [project], onRestored: () => refreshed++ });
  t.after(archived.close);
  button(archived.render(), '归档的 1 个 ▸').props.onClick();
  await button(archived.render(), '找回来').props.onClick();
  assert.equal(calls[1][1].body.archived, false); assert.equal(refreshed, 2);
  const edit = mounted('board/ProjectEditDialog.jsx', { api, project, field: 'name', projects: [], onClose() {}, onSaved() {} });
  t.after(edit.close); edit.render(); change(edit, '改名', '新名字'); await submit(edit);
  assert.deepEqual(calls[2], ['/api/projects/old', { method: 'PATCH', body: { name: '新名字' } }]);
});

for (const kind of ['edit', 'archive', 'restore']) test(`${kind}: double activation sends once; failure keeps the UI and success refreshes`, async t => {
  const project = { id: 'old', name: '旧项目', prefix: 'OLD' };
  const gates = [Promise.withResolvers(), Promise.withResolvers()], requests = [], saved = [];
  const api = (route, options) => { requests.push([route, options]); return gates[requests.length - 1].promise; };
  const config = {
    edit: ['ProjectEditDialog', { field: 'name', onSaved: () => saved.push('edit') }],
    archive: ['ProjectArchiveDialog', { onSaved: () => saved.push('archive') }],
    restore: ['ProjectArchives', { projects: [project, { ...project, id: 'other' }], onRestored: () => saved.push('restore') }],
  };
  const [file, props] = config[kind];
  const h = mounted(`board/${file}.jsx`, { api, project, projects: [], onClose: () => saved.push('closed'), ...props });
  t.after(h.close);
  if (kind === 'edit') change(h, '改名', '保留的新名字');
  if (kind === 'restore') button(h.render(), '归档的 2 个 ▸').props.onClick();
  const event = { preventDefault() {} };
  const action = () => kind === 'edit'
    ? h.node(node => node.type === 'form').props.onSubmit
    : button(h.render(), kind === 'archive' ? '归档' : '找回来').props.onClick;
  const activate = action(), first = activate(event), second = activate(event);
  assert.equal(requests.length, 1);
  assert.deepEqual(saved, []);
  if (kind === 'restore') {
    assert.equal(button(h.render(), '正在找回…').props.disabled, true);
    assert.equal(button(h.render(), '找回来').props.disabled, true);
  } else {
    const dialog = h.node(node => node.type === 'dialog');
    dialog.props.onCancel(event);
    assert.deepEqual(saved, [], 'Escape must not cancel a pending write');
  }
  const errorText = () => {
    const tree = h.render();
    return kind === 'edit' ? text(load('board/ProjectPrefixError.jsx')(component(tree, 'ProjectPrefixError').props)) : text(tree);
  };
  gates[0].reject(failure('这次没有写成，请再试。'));
  await first; await second;
  assert.deepEqual(saved, []);
  assert.match(errorText(), /这次没有写成，请再试。/);
  if (kind === 'edit') assert.equal(h.node(node => node.type === 'input').props.value, '保留的新名字');
  const retry = action()(event);
  assert.doesNotMatch(errorText(), /这次没有写成/);
  gates[1].resolve(project);
  await retry;
  assert.deepEqual(saved, [kind]);
});

test('ungrouped includes missing/unknown projects but never archived projects, and details render the same orders', () => {
  const { ungroupedItems } = load('board/board-data.js', '*');
  const projects = [{ id: 'active' }, { id: 'archived', archived: true }];
  const threads = ['', 'unknown', 'active', 'archived'].map(project => ({ name: `line-${project}`, project }));
  const orders = ['', 'unknown', 'active', 'archived'].map(project_id => ({ id: `order-${project_id}`, title: project_id, project_id }));
  const items = ungroupedItems(projects, threadCounts(threads), threads.filter(thread => thread.project === ''), orders);
  assert.equal(items.lineCount, 2);
  assert.deepEqual(plain(items.blankThreads.map(thread => thread.project)), ['']);
  assert.deepEqual(plain(items.strayProjects), ['unknown']);
  assert.deepEqual(plain(items.orders.map(order => order.project_id)), ['', 'unknown']);
  assert.match(render('UngroupedCard.jsx', { items, onOpen() {} }), /2 条线、2 张单/);
  assert.equal(render('UngroupedCard.jsx', { items: { lineCount: 0, blankThreads: [], strayProjects: [], orders: [] }, onOpen() {} }), '');
  const html = render('BoardUngrouped.jsx', { api: async path => threadReads({ threads }, path), items, onOpenThread() {} });
  assert.match(html, /order-unknown/); assert.doesNotMatch(html, /order-archived/);
});

test('BoardPage reads archived registry only in ordinary mode; a 409 on candidates leaves only the create entry in 她那版', async t => {
  for (const kind of ['generic', 'self', 'member']) {
    const home = kind !== 'generic';
    const requests = [], project = { id: 'p', name: '现有', prefix: 'EX' }, archived = { id: 'old', name: '已归档', archived: true };
    const api = async route => {
      requests.push(route);
      if (route === '/api/projects/candidates') { if (home) throw failure('home', 409); return discovery; }
      if (route === '/api/projects') return [project];
      if (route === '/api/projects?archived=all') {
        if (kind === 'member') throw failure('项目在家那台上建', 409);
        return kind === 'generic' ? [project, archived] : [project];
      }
      if (route === '/api/asks') return { asks: [] };
      assert.ok(!route.startsWith('/api/maps/old'), route);
      const read = threadReads({ threads: [{ name: '旧线', project: 'old', status: 'building' }], maps: { p: { items: [] } } }, route);
      if (read !== undefined) return read;
      throw new Error(route);
    };
    const h = mounted('board/BoardPage.jsx', { api, active: true, orders: [], workspaces: [], route: { layer: 'projects' }, queued: [], onRoute() {}, onNotice() {}, isLocal: true, bridge: { pickProjectDirectory() {}, getProjectDropPath() {} } });
    t.after(h.close);
    h.render(); await flush(); h.render(); await flush();
    const tree = h.render(), drop = component(tree, 'ProjectDropZone');
    assert.equal(drop.props.canManage, kind === 'generic', kind);
    assert.equal(drop.props.canCreate, kind !== 'member', kind);
    assert.equal(drop.props.api, api);
    assert.equal(drop.props.active, true);
    assert.equal(component(h.render({ active: false }), 'ProjectDropZone').props.active, false);
    const html = renderToStaticMarkup(tree);
    assert.match(html, /现有/);
    const labels = { '新建一个空项目': kind !== 'member', '从文件夹添加': kind === 'generic',
      '要不要看看': kind === 'generic', '个像是项目的': kind === 'generic', '项目操作': kind === 'generic' };
    for (const [label, expected] of Object.entries(labels)) assert.equal(html.includes(label), expected, `${kind}: ${label}`);
    if (kind === 'generic') { assert.ok(requests.includes('/api/projects?archived=all')); assert.doesNotMatch(html, /未分组/); }
    else assert.match(html, /未分组/);
    assert.ok(!requests.includes('/api/orders'));
  }
});
