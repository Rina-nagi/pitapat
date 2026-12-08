import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, all, button, click, dispatch, failOnConsoleErrors, idle, load, mount, replaceGlobal, settled, submit, type } from './dom-harness.mjs';

const h = React.createElement;
const FileBrowser = load('FileBrowser.jsx'), FileGrid = load('FileGrid.jsx'), FilePreview = load('FilePreview.jsx'), RawFile = load('FilePreview.jsx', 'RawFile');
const ProjectCreate = load('ProjectCreate.jsx'), DocumentConfirmation = load('DocumentConfirmation.jsx');
const Thumbnail = load('FileThumbnail.jsx', 'Thumbnail'), queueThumbnail = load('FileThumbnail.jsx', 'queueThumbnail');
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const doc = (hash = 'first', state = 'unconfirmed') => ({ name: 'feature-map.md', contentHash: hash, markdown: '# Map', confirmation: { state, confirmedAt: '2026-09-27T00:00:00Z' } });

failOnConsoleErrors();

const tileLabel = node => node.getAttribute('aria-label') ?? node.textContent;
const tiles = root => all(root, '.file-grid > button').map(tileLabel);
const byName = names => [...names].sort((a, b) => a.localeCompare(b));
const tile = (root, name) => all(root, '.file-grid > button').find(node => tileLabel(node) === name);
const crumb = (root, label) => all(root, '.file-breadcrumbs button').find(node => node.textContent === label);
const confirmButton = root => button(root, '确认这一版');
const targetLine = root => root.querySelector('.file-source-line-target .file-line-number')?.textContent;

async function browse(t, props) {
  const view = await mount(h(FileBrowser, props));
  t.after(view.unmount);
  await settled();
  return Object.assign(view, {
    open: async name => { await click(tile(view.container, name)); await settled(); },
    go: async label => { await click(crumb(view.container, label)); await settled(); },
    tool: async label => { await click(button(view.container, label)); await settled(); },
    update: async extra => { props = { ...props, ...extra }; await view.rerender(h(FileBrowser, props)); await settled(); },
  });
}

test('project folders show authoritative fields, create uses cleaned response name and failures retain input', async () => {
  const calls = [], opened = [], held = deferred();
  const service = { list: async () => [{ name: 'Desk', hasFeatureMap: true, modifiedAt: '2026-09-27T00:00:00Z' }], create: name => { calls.push(name); return held.promise; } };
  const grid = await mount(h(FileGrid, { entries: [{ name: 'Desk', kind: 'directory' }], summaries: await service.list() }));
  assert.match(grid.container.textContent, /Desk.*有功能地图/); await grid.unmount();
  const view = await mount(h(ProjectCreate, { service, connected: true, onOpen: value => opened.push(value) }));
  await type(view.container.querySelector('input'), ' New / project ');
  const form = view.container.querySelector('form');
  await act(async () => { form.requestSubmit(); form.requestSubmit(); }); assert.deepEqual(calls, ['New / project']);
  await settled(() => held.resolve({ name: 'New _ project' })); assert.deepEqual(opened, ['New _ project']); await view.unmount();
  const failedOpens = [];
  const failed = await mount(h(ProjectCreate, { service: { ...service, create: async () => { throw Error('Already exists'); } }, connected: true, onOpen: value => failedOpens.push(value) }));
  await type(failed.container.querySelector('input'), 'Keep name'); await submit(failed.container.querySelector('form')); await settled();
  assert.equal(failed.container.querySelector('input').value, 'Keep name'); assert.match(failed.container.textContent, /Already exists/); assert.deepEqual(failedOpens, []);
  await failed.unmount();
});

const fixture = overrides => ({
  files: { locations: async () => [{ id: 'projects', name: 'Projects', kind: 'projects' }, { id: 'workspace:desk', name: 'Desk', kind: 'workspace' }], directory: async (_id, path) => ({ entries: path ? [{ name: 'z.md', kind: 'file' }, { name: 'feature-map.md', kind: 'file' }, { name: 'a.md', kind: 'file' }] : [{ name: 'Desk', kind: 'directory' }], total: 3, returned: 3, truncated: false }), file: async (_id, path) => ({ name: path, type: 'text', content: 'hello', size: 5, returnedBytes: 5 }) },
  projects: { list: async () => [{ name: 'Desk', hasFeatureMap: true }], read: async () => doc(), confirm: async () => doc('first', 'current') },
  connected: true, projectsReady: true, ...overrides,
});
const enterProject = async view => { await view.open('项目'); await view.open('Desk'); };

test('document changes refresh the selected file; sorting, stale reads and failed refresh protect confirmation', async t => {
  const pending = [], props = fixture();
  props.projects.read = (project, file) => { const held = deferred(); pending.push({ project, file, ...held }); return held.promise; };
  const view = await browse(t, props); await enterProject(view);
  assert.deepEqual(tiles(view.container), ['feature-map.md', 'a.md', 'z.md']);
  await view.open('feature-map.md'); assert.equal(pending[0].file, 'feature-map.md'); await settled(() => pending[0].resolve(doc()));
  assert.equal(confirmButton(view.container).disabled, false);
  await view.tool('后退'); await view.open('a.md'); assert.equal(pending[1].file, 'a.md');
  await view.tool('后退'); await view.open('feature-map.md'); await settled(() => pending[2].resolve(doc('new', 'changed')));
  await settled(() => pending[1].resolve({ ...doc('late'), name: 'a.md' }));
  assert.match(view.container.textContent, /改过了，需要重新确认/); assert.equal(view.container.querySelector('.document-scroll').getAttribute('aria-label'), 'feature-map.md');
  await view.update({ revision: 1 }); assert.equal(confirmButton(view.container).disabled, true); assert.equal(pending[3].file, 'feature-map.md');
  await settled(() => pending[3].reject(Error('Offline'))); assert.equal(confirmButton(view.container).disabled, true); assert.match(view.container.textContent, /后台没连上/);
  await view.update({ revision: 2 }); await settled(() => pending[4].resolve({ ...doc('latest', 'changed'), markdown: '# Latest' }));
  assert.match(view.container.querySelector('article').textContent, /Latest/); assert.equal(confirmButton(view.container).disabled, false);
  await view.update({ connected: false }); assert.equal(confirmButton(view.container).disabled, true);
});

test('confirmation shows three states and posts the displayed hash once; 409 refreshes without claiming success', async () => {
  let refreshed = 0; const calls = [], held = deferred();
  const props = { onConfirm: (...args) => { calls.push(args); return held.promise; }, onRefresh: () => refreshed++ };
  const view = await mount(h(DocumentConfirmation, { ...props, document: doc() }));
  assert.match(view.container.textContent, /这一版还没确认/);
  const action = confirmButton(view.container);
  await act(async () => { action.click(); action.click(); }); assert.deepEqual(calls[0], ['feature-map.md', 'first']); assert.equal(calls.length, 1);
  await settled(() => held.reject(Object.assign(Error('Version changed'), { status: 409 }))); assert.equal(refreshed, 1); assert.match(view.container.textContent, /Version changed/);
  await view.rerender(h(DocumentConfirmation, { ...props, document: doc('new', 'changed') })); assert.match(view.container.textContent, /改过了，需要重新确认/);
  await view.rerender(h(DocumentConfirmation, { ...props, document: doc('new', 'current') })); assert.match(view.container.textContent, /已确认 ·/); assert.equal(all(view.container, 'button').length, 0);
  await view.unmount();
});

test('late confirmation response cannot refresh or show errors on another version', async () => {
  let refreshed = 0; const held = deferred();
  const props = { onConfirm: () => held.promise, onRefresh: () => refreshed++ };
  const view = await mount(h(DocumentConfirmation, { ...props, document: doc() }));
  await click(confirmButton(view.container)); await view.rerender(h(DocumentConfirmation, { ...props, document: doc('next') }));
  await settled(() => held.reject(Object.assign(Error('Old version failure'), { status: 409 })));
  assert.equal(refreshed, 0); assert.doesNotMatch(view.container.textContent, /Old version failure/);
  await view.unmount();
});

test('locations, folders first, restricted icons and directory truncation', async t => {
  let calls = 0; const props = fixture();
  props.files.directory = async () => { calls++; return { entries: [{ name: 'z.txt', kind: 'file' }, { name: 'src', kind: 'directory' }, { name: '.mousecrew', kind: 'directory', restricted: true }], total: 250, returned: 200, truncated: true }; };
  const view = await browse(t, props);
  assert.deepEqual(tiles(view.container), byName(['Desk', '项目']));
  await view.open('Desk');
  assert.match(view.container.textContent, /一共 250 项，这里只显示前 200 项/);
  assert.deepEqual(tiles(view.container), ['.mousecrew，不能查看', 'src', 'z.txt']);
  const locked = tile(view.container, '.mousecrew，不能查看');
  assert.equal(locked.disabled, true); await click(locked); await settled(); assert.equal(calls, 1);
});

test('breadcrumb ancestors, backward/forward and new navigation discard forward history', async t => {
  const props = fixture();
  props.files.directory = async (_id, path) => ({ entries: path === 'Desk' ? [{ name: 'nested', kind: 'directory' }] : path ? [] : [{ name: 'Desk', kind: 'directory' }] });
  const view = await browse(t, props); await enterProject(view); await view.open('nested');
  const current = label => crumb(view.container, label).getAttribute('aria-current');
  await view.go('项目'); assert.equal(current('项目'), 'page');
  await view.tool('后退'); assert.equal(current('nested'), 'page');
  await view.tool('前进'); assert.equal(current('项目'), 'page');
  await view.tool('后退'); await view.go('文件'); assert.equal(button(view.container, '前进').disabled, true);
});

test('out-of-order directory and file responses cannot replace the later destination', async t => {
  const requests = [], reads = [], props = fixture();
  props.files.directory = (id, path) => { const held = deferred(); requests.push({ id, path, ...held }); return held.promise; };
  const view = await browse(t, props);
  await view.open('项目'); await view.tool('后退'); await view.open('Desk');
  assert.deepEqual(requests.map(request => request.id), ['projects', 'workspace:desk']);
  const listing = { entries: [{ name: 'new.txt', kind: 'file' }, { name: 'first.txt', kind: 'file' }, { name: 'second.txt', kind: 'file' }] };
  await settled(() => requests[1].resolve(listing)); await settled(() => requests[0].resolve({ entries: [{ name: 'old.txt', kind: 'file' }] }));
  assert.deepEqual(tiles(view.container), ['first.txt', 'new.txt', 'second.txt']);
  props.files.file = (_id, path) => { const held = deferred(); reads.push({ path, ...held }); return held.promise; };
  await view.open('first.txt'); await view.tool('后退'); await settled(() => requests[2].resolve(listing)); await view.open('second.txt');
  assert.deepEqual(reads.map(read => read.path), ['first.txt', 'second.txt']);
  await settled(() => reads[1].resolve({ name: 'second.txt', type: 'text', content: 'second' })); await settled(() => reads[0].resolve({ name: 'first.txt', type: 'text', content: 'first' }));
  assert.match(view.container.querySelector('.file-source').textContent, /second/); assert.doesNotMatch(view.container.querySelector('.file-source').textContent, /first/);
});

for (const [code, message] of [['path_not_found', '删除或改名'], ['path_changed', '被替换'], ['protected_path', '受保护'], ['outside_root', '允许范围以外'], ['location_unavailable', '文件夹不在了'], ['location_not_found', '位置已经不存在'], ['invalid_path', '路径无法打开'], ['not_file', '不是文件'], ['not_directory', '不是文件夹'], [null, '后台没连上']]) test(`file failure ${code || 'offline'} remains navigable`, async t => {
  const props = fixture(); props.files.directory = async () => { throw Object.assign(Error('private path'), code ? { code, status: 404 } : {}); };
  const view = await browse(t, props); await view.open('Desk');
  assert.match(view.container.textContent, new RegExp(message)); assert.doesNotMatch(view.container.textContent, /private path/);
  assert.ok(button(view.container, '返回上一层')); assert.ok(button(view.container, '刷新'));
  await view.tool('返回上一层'); assert.equal(tiles(view.container).length, 2);
});

test('file previews: raw text is escaped, Markdown reuses renderer, images fail closed and binary has no content', async () => {
  const attack = '<script>attack()</script><img onerror="attack()">';
  const raw = await mount(h(RawFile, { content: attack + '\nsecond', line: 2 }));
  assert.match(raw.container.innerHTML, /&lt;script&gt;/); assert.ok(!raw.container.querySelector('script, img'), 'raw text creates no elements');
  assert.ok(raw.container.querySelector('.file-line-number')); assert.equal(targetLine(raw.container), '2'); await raw.unmount();
  for (const name of ['a.html', 'a.svg', 'a.md']) {
    const view = await mount(h(FilePreview, { file: { name, type: 'text', content: attack, size: 300000, returnedBytes: 262144, truncated: true } }));
    assert.match(view.container.textContent, /全文共.*这里只显示开头/);
    const mode = view.container.querySelector('.file-preview-mode');
    if (name.endsWith('.md')) {
      const article = view.container.querySelector('article.document-markdown');
      assert.ok(article);
      await click(mode);
    } else assert.ok(!mode, 'only Markdown has a toggle');
    assert.ok(view.container.querySelector('.file-source').textContent.includes(attack)); await view.unmount();
  }
  const render = async file => { const view = await mount(h(FilePreview, { file })), html = view.container.innerHTML; await view.unmount(); return html; };
  const image = { name: 'a.png', type: 'image', mimeType: 'image/png', encoding: 'base64', content: 'AA==', size: 100 };
  assert.match(await render(image), /<img/);
  const truncated = await render({ ...image, truncated: true, size: 400000 });
  assert.doesNotMatch(truncated, /<img/); assert.match(truncated, /这一版看不了完整图片/);
  assert.doesNotMatch(await render({ ...image, mimeType: 'image/svg+xml' }), /<img/);
  const binary = await render({ name: 'a.bin', type: 'binary', mimeType: 'application/octet-stream', size: 200, content: 'never expose' });
  assert.doesNotMatch(binary, /never expose/); assert.match(binary, /application\/octet-stream.*200 B/);
});

test('the same line request scrolls and highlights again after the user moves away', async t => {
  let release, scrolls = 0;
  const setTimer = globalThis.setTimeout;
  t.mock.method(Element.prototype, 'scrollIntoView', () => { scrolls++; });
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...rest) => ms === 250 ? (release = fn, 0) : setTimer(fn, ms, ...rest));
  const props = { content: 'one\ntwo\nthree', line: 2 };
  const view = await mount(h(RawFile, { ...props, locateRequest: 1 }));
  assert.equal(scrolls, 1); assert.equal(targetLine(view.container), '2');
  release(); await dispatch(view.container.querySelector('.file-source'), new Event('scroll')); assert.equal(targetLine(view.container), undefined);
  await view.rerender(h(RawFile, { ...props, locateRequest: 2 })); assert.equal(scrolls, 2); assert.equal(targetLine(view.container), '2');
  await view.unmount();
});

test('project creation opens returned folder; only direct Markdown has confirmation and revision reloads', async t => {
  const props = fixture(), confirmed = [], created = [];
  props.projects.create = async name => { created.push(name); return { name: 'Clean name' }; };
  props.projects.confirm = async (...args) => { confirmed.push(args); return doc('first', 'current'); };
  const view = await browse(t, props); await view.open('项目'); await view.open('新建项目');
  await type(view.container.querySelector('form input'), 'Clean / name'); await submit(view.container.querySelector('form')); await settled();
  assert.deepEqual(created, ['Clean / name']); assert.equal(crumb(view.container, 'Clean name').getAttribute('aria-current'), 'page');
  await view.open('feature-map.md'); await click(confirmButton(view.container)); await settled();
  assert.deepEqual(confirmed, [['Clean name', 'feature-map.md', 'first']]);
  const classify = load('fileAddress.js', 'projectDocument');
  assert.equal(classify({ location: { id: 'projects' }, path: 'Desk/sub/a.md', kind: 'file' }), null); assert.equal(classify({ location: { id: 'workspace:desk' }, path: 'a.md', kind: 'file' }), null);
});

const deviceFiles = (remoteState = 'ready', capability = true) => {
  const calls = [], pending = [];
  const devices = [{ id: 'B', name: '服务器', kind: 'ssh', state: remoteState, reason: 'dropped', capabilities: capability ? ['files-image'] : [] }, { id: 'A', name: 'Local', kind: 'local', state: 'ready', capabilities: ['files-image'] }];
  const clients = Object.fromEntries(devices.map(device => [device.id, { revision: () => 0, fileService: {
    locations: async () => { calls.push([device.id, 'locations']); return [{ id: 'workspace:desk', name: 'backend' }, { id: 'projects', name: 'Projects' }]; },
    directory: async (location, path) => { calls.push([device.id, 'directory', location, path]); return { entries: [{ name: 'nested', kind: 'directory' }, { name: 'large.png', kind: 'file', size: 25 * 1024 * 1024 }] }; },
    image: (location, path, options) => { const held = deferred(); pending.push({ ...held, options }); calls.push([device.id, 'image', location, path]); return held.promise; },
    file: async (location, path) => { calls.push([device.id, 'file', location, path]); return { name: path, type: 'image', size: 400000, truncated: true }; },
  }, projectService: { list: async () => [], read: async () => doc(), confirm: async () => doc() } }]));
  return { calls, pending, props: { deviceId: 'A', devices, deviceClient: id => clients[id], connected: true, projectsReady: true } };
};

test('device file root is identical from either App, local first, offline reason and both click gates prevent entry', async t => {
  for (const deviceId of ['A', 'B']) {
    const f = deviceFiles('offline'), view = await browse(t, { ...f.props, deviceId });
    assert.deepEqual(tiles(view.container), ['这台电脑', '服务器，连不上']);
    const offline = tile(view.container, '服务器，连不上');
    assert.equal(offline.disabled, true); assert.match(offline.textContent, /网络断了/);
    await click(offline); await settled(); assert.equal(f.calls.length, 0);
    await view.open('这台电脑'); assert.deepEqual(f.calls, [['A', 'locations']]); await view.unmount();
  }
});

test('single-device file root remains locations, not a redundant device layer', async t => {
  const f = deviceFiles(), view = await browse(t, { ...f.props, devices: f.props.devices.filter(device => device.id === 'A') });
  assert.deepEqual(tiles(view.container), byName(['backend', '项目']));
  assert.deepEqual(f.calls, [['A', 'locations']]); assert.ok(!button(view.container, '这台电脑'), 'one device has no device layer');
});

test('cross-device breadcrumbs and history bind every directory to its device, even after removal', async t => {
  const f = deviceFiles(), view = await browse(t, f.props);
  await view.open('服务器'); await view.open('backend'); await view.open('nested');
  assert.deepEqual(f.calls.at(-1), ['B', 'directory', 'workspace:desk', 'nested']);
  const current = label => crumb(view.container, label).getAttribute('aria-current');
  for (const label of ['backend', '服务器', '文件']) { await view.go(label); assert.equal(current(label), 'page'); }
  await view.tool('后退'); assert.equal(current('服务器'), 'page');
  await view.tool('前进'); assert.equal(current('文件'), 'page');
  await view.open('这台电脑'); assert.deepEqual(f.calls.at(-1), ['A', 'locations']); assert.equal(button(view.container, '前进').disabled, true);
  await view.go('文件'); await view.open('服务器');
  await view.update({ devices: f.props.devices.filter(device => device.id === 'A') });
  assert.deepEqual(f.calls.at(-1), ['A', 'locations']); assert.ok(!button(view.container, '服务器'), 'a removed device leaves the root');
});

test('full image capability routes by selected device, loading includes size, 413 is Chinese, leaving aborts late bytes', async t => {
  const f = deviceFiles(), view = await browse(t, f.props);
  await view.open('服务器'); await view.open('backend'); await view.open('large.png');
  assert.deepEqual(f.calls.at(-1), ['B', 'image', 'workspace:desk', 'large.png']); assert.match(view.container.textContent, /正在取图…（25 MB）/);
  await settled(() => f.pending[0].reject(Object.assign(Error('private English path'), { status: 413, code: 'too_large' })));
  assert.match(view.container.textContent, /图片共 25 MB，超过了 20 MB，这一版看不了/); assert.doesNotMatch(view.container.textContent, /private English/);
  await view.tool('刷新');
  await view.go('文件'); assert.equal(f.pending[1].options.signal.aborted, true);
  await settled(() => f.pending[1].resolve({ type: 'image/png', size: 1024 })); assert.ok(!view.container.querySelector('.file-content'), 'late bytes after leaving show nothing');
});

test('old backend retains file endpoint and upgrade hint; image errors never leak English', async t => {
  const f = deviceFiles('ready', false), view = await browse(t, f.props);
  await view.open('服务器'); await view.open('backend'); await view.open('large.png');
  assert.deepEqual(f.calls.at(-1), ['B', 'file', 'workspace:desk', 'large.png']); assert.equal(f.pending.length, 0);
  assert.match(view.container.querySelector('.file-content').textContent, /那台的后台升级以后能看整张/); await view.unmount();
  const error = load('fileErrors.js', 'fileError');
  for (const [code, message] of [['permission_denied', '没有权限读这个文件'], ['read_failed', '这个文件现在读不了'], ['file_changed', '这个文件正在变，稍后再点一次'], ['not_image', '不是可查看的图片'], ['path_not_found', '删除或改名']]) {
    assert.match(error({ code, message: 'English private path', status: 500 }), new RegExp(message));
  }
  assert.equal(error({ code: 'too_large', status: 413 }), '图片超过了 20 MB，这一版看不了');
  assert.equal(error({ code: 'too_large', status: 413 }, 25 * 1024 * 1024), '图片共 25 MB，超过了 20 MB，这一版看不了');
  assert.equal(load('fileErrors.js', 'fileTabError')({ code: 'too_large', status: 413 }), '图片超过了 20 MB，这一版看不了');
});

function objectUrls(t, url) {
  const made = [], revoked = [];
  t.mock.method(URL, 'createObjectURL', blob => { made.push(blob); return url(made.length); });
  t.mock.method(URL, 'revokeObjectURL', value => { revoked.push(value); });
  return { made, revoked };
}

test('thumbnail observer skips hidden, oversized and unsupported files; directory teardown cancels and releases URLs', async t => {
  const observers = [], reads = [];
  class Observer { constructor(callback) { this.callback = callback; observers.push(this); } observe(target) { this.target = target; } disconnect() { this.disconnected = true; } }
  replaceGlobal(t, 'IntersectionObserver', Observer);
  const { made, revoked } = objectUrls(t, count => `blob:${count - 1}`);
  const files = { image(location, path, options) { const held = deferred(); reads.push({ location, path, options, ...held }); return held.promise; } };
  const props = { entry: { name: 'a.png', kind: 'file', size: 300000 }, files, address: { location: { id: 'desk' }, path: 'folder' }, enabled: true };
  const intersect = (observer, isIntersecting) => settled(() => observer.callback([{ isIntersecting }]));
  const view = await mount(h(Thumbnail, props)); await settled(); assert.equal(reads.length, 0);
  assert.ok(observers[0].target === view.container.querySelector('.file-grid-thumbnail'), 'observes the thumbnail tile');
  await intersect(observers[0], false); assert.equal(reads.length, 0);
  await intersect(observers[0], true); assert.equal(reads.length, 1);
  assert.equal(reads[0].path, 'folder/a.png'); await settled(() => reads[0].resolve({ type: 'image/png' }));
  assert.equal(view.container.querySelector('img').getAttribute('src'), 'blob:0'); await view.unmount(); assert.deepEqual(revoked, ['blob:0']);
  const late = await mount(h(Thumbnail, props)); await intersect(observers.at(-1), true); await late.unmount();
  assert.equal(reads[1].options.signal.aborted, true); await settled(() => reads[1].resolve({ type: 'image/png' })); assert.equal(made.length, 1);
  for (const changes of [{ entry: { ...props.entry, size: 2 * 1024 * 1024 + 1 } }, { enabled: false }]) {
    const count = observers.length, skipped = await mount(h(Thumbnail, { ...props, ...changes })); await settled(); assert.equal(observers.length, count); await skipped.unmount();
  }
  const failed = await mount(h(Thumbnail, props)); await intersect(observers.at(-1), true);
  await settled(() => reads[2].reject(Error('private error'))); assert.ok(!failed.container.querySelector('img'), 'failed thumbnail shows no image'); assert.doesNotMatch(failed.container.textContent, /private error/);
  await failed.unmount();
});

test('thumbnail queue shares three slots per device across grids, cancellation removes queued work', async () => {
  const requests = [], delivered = [];
  const files = { image(_location, path, options) { const held = deferred(); requests.push({ path, options, ...held }); return held.promise; } };
  const cancel = Array.from({ length: 8 }, (_, index) => queueThumbnail(files, 'desk', String(index), blob => delivered.push(blob)));
  await idle(); assert.equal(requests.length, 3); cancel[6]();
  requests[0].resolve({ type: 'image/png' }); await idle(); assert.equal(requests.length, 4); assert.equal(requests[3].path, '3');
  cancel.forEach(fn => fn()); assert.ok(requests.every(request => request.options.signal.aborted));
  requests.slice(1).forEach(request => request.resolve({ type: 'image/png' })); await idle(); assert.equal(requests.length, 4); assert.equal(delivered.length, 1);
});

test('full image preview revokes object URLs on replacement and exit', async t => {
  const { revoked } = objectUrls(t, count => `blob:${count}`);
  const file = { type: 'image', name: 'large.png', mimeType: 'image/png', blob: { size: 1200000 } };
  const src = view => view.container.querySelector('img').getAttribute('src');
  const view = await mount(h(FilePreview, { file })); assert.equal(src(view), 'blob:1');
  await view.rerender(h(FilePreview, { file: { ...file, blob: { size: 1400000 } } })); assert.deepEqual(revoked, ['blob:1']); assert.equal(src(view), 'blob:2');
  await view.unmount(); assert.deepEqual(revoked, ['blob:1', 'blob:2']);
});
