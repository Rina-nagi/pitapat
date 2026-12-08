import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, all, button as buttonIn, click, failOnConsoleErrors, load, mount, settled } from './dom-harness.mjs';

const h = React.createElement;
const MemoryLibraryPage = load('MemoryLibraryPage.jsx'), MemoryExternalPage = load('MemoryExternalPage.jsx'), MemoryExternalPrompt = load('MemoryExternalPrompt.jsx');
const MemoryExternalEntries = load('MemoryExternalEntries.jsx'), MemoryExternalRecalls = load('MemoryExternalRecalls.jsx'), MemoryEntryCard = load('MemoryEntryCard.jsx'), MemoryRecallRound = load('MemoryRecallRound.jsx');
const route = '/api/workspaces/companion/memory/external';
const when = '2026-11-18T12:00:00Z';
const file = state => ({ state, updatedAt: state === 'present' ? when : null, stale: false });
const summary = (started, entries = 'missing', recalls = 'missing') => ({ started, connectedAt: null, entries: file(entries), recalls: file(recalls) });
const offline = '暂时连不上记忆库，请检查连接后重试。';
const trust = '接入以后，小机写进这个工作区的召回文件会在小机的窗口里直接运行，能做的事和你自己运行的程序一样。';
const forbidden = /沙箱|隔离|安全/;
const fail = (status, code, message = `后台原文 ${status}`) => Object.assign(Error(message), { status, code });

failOnConsoleErrors();

function requests() {
  const calls = [];
  const client = { api: (route, options = {}) => new Promise((resolve, reject) => calls.push({ route, ...options, resolve, reject })) };
  return { calls, client };
}

function StartingHost({ props, record }) {
  const [starting, setStarting] = React.useState(false);
  const onStarting = React.useRef(value => { record(value); setStarting(value); }).current;
  return h(MemoryExternalPage, { ...props, starting, onStarting });
}

async function fixture(t, input = {}, Component = 'page') {
  const { calls, client } = requests(), lock = [];
  let props = { client, workspaceId: 'companion', route, connected: true, onClose() {}, ...input };
  const element = () => Component === 'page' ? h(StartingHost, { props, record: value => lock.push(value) }) : h(Component, props);
  const view = await mount(element()); t.after(view.unmount); await settled();
  const root = view.container;
  const button = label => buttonIn(root, label);
  const press = async label => { const action = button(label); assert.ok(action, label); await click(action); await settled(); };
  const reply = (value, index = -1) => settled(() => calls.at(index).resolve(value));
  const reject = (error, index = -1) => settled(() => calls.at(index).reject(error));
  const update = async next => { props = { ...props, ...next }; await view.rerender(element()); await settled(); };
  const routes = () => calls.map(call => call.route);
  const pageRoutes = () => routes().filter(path => !path.includes('/prompt?') && !path.includes('/entries'));
  return { view, root, button, press, calls, routes, pageRoutes, reply, reject, update, lock, text: () => root.textContent };
}

const entriesFixture = t => fixture(t, { summary: { ...file('present'), stale: false } }, MemoryExternalEntries);
const cardIds = root => all(root, '[data-memory-id]').map(node => node.dataset.memoryId);
const promptDialog = root => root.querySelector('dialog.memory-external-prompt');
const entriesReads = f => f.routes().filter(path => path.startsWith(`${route}/entries`)).length;
const recallsShown = root => /最近的记录在上，展开看这一轮浮了什么/.test(root.textContent);
const show = async (t, element) => { const view = await mount(element); t.after(view.unmount); await settled(); return view.container; };

test('1, 3, 11: source navigation preserves vector and locks both sources plus workspace during start or disconnect', async t => {
  const { client, calls } = requests();
  let props = { workspaces: [{ id: 'companion', windows: [] }], client, agents: {}, connected: true };
  const view = await mount(h(MemoryLibraryPage, props)); t.after(view.unmount); await settled();
  const root = view.container, update = async next => { props = { ...props, ...next }; await view.rerender(h(MemoryLibraryPage, props)); await settled(); };
  const button = label => buttonIn(root, label), press = async label => { await click(button(label)); await settled(); };
  const workspace = () => root.querySelector('#memory-workspace');
  const reads = path => calls.filter(call => call.route === path).length;
  assert.equal(button('内置').getAttribute('aria-pressed'), 'true');
  assert.equal(button('外部').getAttribute('aria-pressed'), 'false');
  assert.ok(workspace());
  assert.ok(root.querySelector('.memory-workspace-switches'));
  assert.equal(reads('/api/workspaces/companion/memory-switches'), 1);
  assert.equal(reads(route), 1, 'the built-in switches read their own connectedAt from the external summary');
  assert.equal(reads('/api/workspaces/companion/memory'), 1, 'the built-in entries list reads its own first page');
  const switchesSummary = calls.find(call => call.route === route);
  await press('向量 key'); assert.ok(!workspace(), 'the vector key page has no workspace picker');
  assert.equal(switchesSummary.signal.aborted, true, 'leaving the built-in library aborts the switches summary read');
  await press('外部');
  assert.equal(button('外部').getAttribute('aria-pressed'), 'true');
  assert.ok(workspace()); assert.ok(root.querySelector('section.memory-external'));
  assert.ok(!root.querySelector('.memory-workspace-switches'), 'the inner switches stay with the built-in library');
  assert.ok(!root.querySelector('[aria-label="记忆库分区"]'), 'the built-in sections stay with the built-in library');
  assert.equal(reads('/api/workspaces/companion/memory-switches'), 1); assert.equal(reads(route), 2, 'the external page reads its own summary once');
  const pageSummary = calls.at(-1); assert.equal(pageSummary.route, route);
  await settled(() => pageSummary.resolve(summary(false)));
  await press('接入'); const start = calls.at(-1); assert.equal(start.route, `${route}/start`);
  assert.ok(button('外部').disabled && button('内置').disabled && workspace().disabled);
  await press('内置'); assert.ok(root.querySelector('section.memory-external'), 'a pending start keeps the external page');
  await settled(() => start.resolve(summary(true)));
  assert.equal(button('内置').disabled, false);
  await update({ connected: false }); assert.ok(button('内置').disabled && workspace().disabled);
  await update({ connected: true }); await press('内置');
  assert.ok(root.querySelector('.memory-vector-settings'));
  assert.equal(button('向量 key').getAttribute('aria-pressed'), 'true');
});

test('2, 3, 6: opening, starting and refreshing are distinct; no detail requests before usable files', async t => {
  const f = await fixture(t);
  assert.deepEqual(f.routes(), [route]);
  await f.reply(summary(false, 'present', 'present'));
  assert.match(f.text(), /还没有接入外部记忆库/);
  assert.match(f.text(), /已经有自己的记忆库？让小机把条目和召回记录接到这里看。/);
  assert.ok(f.text().includes(trust));
  const begin = f.button('接入');
  await click(begin);
  const start = f.calls.at(-1);
  assert.equal(start.route, `${route}/start`); assert.equal(start.method, 'POST'); assert.deepEqual(start.body, {});
  const busy = f.root.querySelector('button[aria-busy="true"]');
  assert.ok(busy.disabled); await click(busy); assert.equal(f.calls.length, 2);
  await settled(() => start.resolve(summary(true)));
  assert.deepEqual(f.lock, [true, false]);
  assert.ok(promptDialog(f.root));
  assert.match(f.text(), /还没看到接入结果 · 这个工作区.*条目和召回记录都还没到.*请让小机核一下/);
  assert.doesNotMatch(f.text(), /已接入|0 条/);
  await f.press('关闭'); assert.ok(!promptDialog(f.root), 'closing the prompt removes it');
  await f.press('查看接入说明'); assert.ok(promptDialog(f.root));
  assert.deepEqual(f.pageRoutes(), [route, `${route}/start`]);
  await f.press('关闭');
  await f.press('刷新'); await f.reply(summary(true));
  assert.deepEqual(f.pageRoutes(), [route, `${route}/start`, route]);
  await f.press('刷新'); const old = f.calls.at(-1).signal;
  await f.update({ workspaceId: 'desk+room' }); assert.equal(old.aborted, true);
  assert.equal(f.calls.at(-1).route, route.replace('companion', 'desk%2Broom'));
});

test('3, 11: failed start reports once, rereads summary and uses recovered result if the write did land', async t => {
  const f = await fixture(t); await f.reply(summary(false));
  for (const [err, expected] of [[fail(500), '没能记下接入，请重试。'], [fail(400), '后台原文 400'], [fail(404), '后台原文 404'], [fail(409, 'not_local'), '后台原文 409'], [Error('network'), offline], [fail(500, 'external_unreadable'), '后台原文 500']]) {
    await f.press('接入'); await f.reject(err);
    assert.equal(f.calls.at(-1).route, route);
    assert.equal(f.root.querySelector('[role="alert"]').textContent, expected);
    assert.match(f.text(), /还没有接入外部记忆库/);
    assert.ok(!promptDialog(f.root), 'a failed start opens no prompt');
    await f.reply(summary(err.code === 'external_unreadable'));
  }
  assert.match(f.text(), /还没看到接入结果/);
  await f.update({ connected: false }); assert.equal(f.text(), offline);
  assert.equal(all(f.root, 'button').length, 0);
});

test('7, 8, 10, 11, 13: the summary gates both sections, and the entries list only mounts once its file is there', async t => {
  const f = await fixture(t);
  await f.reject(fail(409, 'home_required', '请在家那台接外部记忆库。'));
  assert.match(f.text(), /请在家那台接外部记忆库。/);
  await f.press('刷新'); await f.reply(summary(true, 'refused', 'unreadable'));
  assert.match(f.text(), /还没看到接入结果 · 这个工作区.*App 不读这份：它不是普通文件/);
  await f.press('召回监控'); assert.match(f.text(), /这份暂时读不了，请稍后刷新。/);
  assert.deepEqual(f.routes(), [route, route]);
  await f.press('记忆条目');
  assert.equal(entriesReads(f), 0, '条目那份文件读不了，就不挂条目那一节');
  await f.press('刷新'); await f.reply(summary(true, 'missing', 'present'));
  assert.match(f.text(), /还没看到条目快照。/);
  assert.equal(entriesReads(f), 0, '条目那份文件不在，就不挂条目那一节');
  await f.press('刷新'); await f.reply(summary(true, 'present', 'present'));
  assert.equal(f.calls.at(-1).route, `${route}/entries`, '条目那一节挂上就按页读第一页');
  assert.deepEqual(f.pageRoutes(), [route, route, route, route], '页面自己不整份拉条目，等条目那一节按页读');
  await f.press('召回监控'); const lateRecall = f.calls.at(-1); assert.equal(lateRecall.route, `${route}/recall-log?limit=50`);
  await f.press('记忆条目'); assert.equal(lateRecall.signal.aborted, true);
  await settled(() => lateRecall.resolve({ rounds: ['late'], skipped: 0 }));
  assert.ok(!recallsShown(f.root), '换走以后迟到的召回那份不进画面');
  await f.press('召回监控'); await f.reply({ rounds: [], skipped: 0 });
  assert.ok(recallsShown(f.root));
  const reads = entriesReads(f);
  await f.press('记忆条目');
  assert.equal(entriesReads(f), reads + 1, '换回条目那一节就挂上条目');
  assert.ok(!recallsShown(f.root), '换到条目那一节，召回那一份不能留在画面上');
  await f.press('召回监控');
  assert.ok(!recallsShown(f.root), 'the first render cannot consume an entry snapshot as a recall report');
  assert.match(f.text(), /正在读取召回监控/);
  assert.doesNotMatch(f.text(), forbidden);
});

test('13: late summary and late POST cannot write into a new workspace, disconnected page or departed source', async t => {
  const f = await fixture(t);
  const first = f.calls[0];
  await f.update({ workspaceId: 'desk' }); assert.equal(first.signal.aborted, true);
  await f.reply(summary(false)); await settled(() => first.resolve(summary(true, 'present')));
  assert.match(f.text(), /还没有接入/);
  await f.press('接入'); const start = f.calls.at(-1);
  await f.update({ connected: false }); assert.equal(start.signal.aborted, true);
  assert.deepEqual(f.lock, [true, false]);
  await settled(() => start.resolve(summary(true, 'present')));
  assert.equal(f.text(), offline);
  await f.update({ connected: true }); await f.reply(summary(false));
  await f.press('接入'); const left = f.calls.at(-1); await f.view.unmount();
  assert.equal(left.signal.aborted, true); const count = f.calls.length;
  await settled(() => left.reject(fail(500))); assert.equal(f.calls.length, count);
});

test('4, 5, 11, 13, 14: three prompt lanes copy verbatim; stale requests, close and clipboard failures do not signal connection', async t => {
  const seen = []; let copyFails = false;
  t.mock.method(navigator.clipboard, 'writeText', async value => { seen.push(value); if (copyFails) throw Error('clipboard'); });
  const f = await fixture(t, {}, MemoryExternalPrompt);
  const field = () => f.root.querySelector('textarea');
  assert.match(f.text(), /接入外部记忆库.*请粘贴或转发以下提示词给小机，协助接入记忆库.*你的小机用的是哪种窗口/);
  assert.ok(f.text().includes(trust));
  assert.equal(f.button('Claude').getAttribute('aria-pressed'), 'true'); assert.ok(f.button('复制提示词').disabled);
  await f.press('Pi'); await f.press('其他');
  assert.deepEqual(f.routes(), ['claude', 'pi', 'other'].map(kind => `${route}/prompt?kind=${kind}`));
  assert.ok(f.calls[0].signal.aborted && f.calls[1].signal.aborted);
  const prompt = '\n{{在这里写库的名字…}}\n<script>只是文字</script>\n';
  await f.reply({ prompt, platform: 'posix' }); await f.reply({ prompt: 'late Claude' }, 0); await f.reject(fail(500), 1);
  assert.equal(field().value, prompt); assert.equal(field().readOnly, true); assert.ok(!f.root.querySelector('script'), 'the prompt is text');
  assert.match(f.text(), /其他窗口没有自动召回，只能请小机按需查找。/);
  await f.press('复制提示词'); assert.deepEqual(seen, [prompt]); assert.match(f.text(), /已复制/);
  assert.doesNotMatch(f.text(), /已接入|posix/);
  copyFails = true; await f.press('复制提示词');
  assert.match(f.text(), /没复制上：剪贴板暂时不可用。可以选中上面的提示词手动复制。/);
  await f.press('Claude'); await f.reply({ prompt: 'Claude 本档' });
  assert.match(f.text(), /复制 Claude 这档的完整指引；装在哪、数据在哪，可以发给小机时补上。/);
  await f.press('Pi'); await f.reply({ prompt: 'Pi 本档' }); assert.match(f.text(), /复制 Pi 这档的完整指引/);
  assert.doesNotMatch(`${f.text()}${field().value}`, forbidden);
  await f.press('Claude'); await f.reject(fail(500)); assert.ok(f.button('复制提示词').disabled);
  assert.match(f.text(), /后台原文 500/);
  await f.press('Pi'); const pending = f.calls.at(-1); await f.view.unmount(); assert.equal(pending.signal.aborted, true);
  await settled(() => pending.resolve({ prompt: 'closed' }));
});

const externalEntry = (id, patch) => ({ id, title: `外部样条 ${id}`, content: '正文', quote: '原话内容', happenedAt: '周三', updatedAt: when, source: 'external', status: 'current', topics: ['话题甲', '话题甲'], links: [], ...patch });
test('8, 9: external snapshot cards have read-only fields, duplicate values and link targets scoped to the snapshot', async t => {
  const entries = [externalEntry('a', { links: [{ to: 'b', why: '同一朵花', label: {} }, { to: 'b', why: '可以重复', label: '花' }], confidence: 0 }), externalEntry('b')];
  const opened = [], root = await show(t, h(MemoryEntryCard, { entry: entries[0], expanded: true, entriesById: new Map(entries.map(e => [e.id, e])), onOpenLink: id => opened.push(id), onReturnLink: () => opened.push('back') }));
  const body = root.textContent;
  for (const value of ['外部 · 只读', '外部库条目', '正文', '原话', '话题甲', '周三', '改过的时刻', '加成信息', '同一朵花', '花 · 可以重复']) assert.ok(body.includes(value), value);
  assert.equal(all(root, '.memory-bonus-topics li').length, 2, 'a repeated topic shows twice');
  assert.doesNotMatch(body, /修改|删除|留下|触发词|别名|反触发|核过|没核|写入时刻|\[object Object\]/);
  const links = all(root, 'button').filter(node => node.textContent.startsWith('看那一条'));
  assert.equal(links.length, 2);
  await click(links[0]); await click(buttonIn(root, '返回原条目')); assert.deepEqual(opened, ['b', 'back']);
  assert.equal(root.querySelector('[role="meter"]').getAttribute('aria-valuenow'), '0');
});

test('8, 9: an external link target that is not on this page says to read on; the own library keeps its own line', async t => {
  const entry = externalEntry('a', { links: [{ to: 'later', why: '还没翻到' }] });
  const body = (await show(t, h(MemoryEntryCard, { entry, expanded: true, entriesById: new Map(), onOpenLink() {} }))).textContent;
  assert.match(body, /那一条还没读到，往下翻读到以后再点。/);
  assert.match(body, /还没翻到/);
  assert.doesNotMatch(body, /请刷新列表/);
  const own = { ...externalEntry('b', { source: 'import', links: [{ to: 'gone', why: '不在' }] }), status: 'current', triggers: [], aliases: [], antiTriggers: [] };
  const ownBody = (await show(t, h(MemoryEntryCard, { own: true, entry: own, expanded: true, entriesById: new Map(), onOpenLink() {} }))).textContent;
  assert.match(ownBody, /另一条不在当前列表里，请刷新列表。/);
});

test('paging: the first page, then the next at the bottom; skipped adds up; a repeated id keeps the first one', async t => {
  const f = await entriesFixture(t);
  assert.equal(f.calls.at(-1).route, `${route}/entries`, 'the first page asks without a cursor');
  const a1 = externalEntry('a1'), a2 = externalEntry('a2');
  await f.reply({ entries: [a1, a2], skipped: 1, truncated: false, updatedAt: when, nextCursor: 'page-2' });
  assert.deepEqual(cardIds(f.root), ['a1', 'a2']);
  assert.match(f.text(), /有 1 行条目没读懂，已跳过/);
  assert.doesNotMatch(f.text(), /条目太多/);
  await f.press('读取更多条目');
  assert.equal(f.calls.at(-1).route, `${route}/entries?cursor=page-2`);
  await f.reply({ entries: [externalEntry('a3'), a2], skipped: 2, truncated: true, updatedAt: when, nextCursor: null });
  assert.deepEqual(cardIds(f.root), ['a1', 'a2', 'a3'], '跨页重复的 id 只留先到的');
  assert.match(f.text(), /有 3 行条目没读懂.*条目太多，只显示了前面一部分/);
  assert.ok(!f.button('读取更多条目'), '到头了就不再取');
});

test('paging: an old backend without nextCursor is one page that still shows; a rewrite restarts from page one', async t => {
  const old = await entriesFixture(t);
  await old.reply({ entries: [externalEntry('old')] });
  assert.deepEqual(cardIds(old.root), ['old']);
  assert.ok(!old.button('读取更多条目'), '没有 nextCursor 就当一页到头');
  await old.view.unmount();
  const f = await entriesFixture(t);
  await f.reply({ entries: [externalEntry('a1')], skipped: 0, truncated: false, updatedAt: when, nextCursor: 'page-2' });
  assert.deepEqual(cardIds(f.root), ['a1']);
  await f.press('读取更多条目');
  await f.reject(fail(409, 'snapshot_changed', '这份文件换过或者不在了，请从第一页重新读。'));
  assert.equal(f.calls.at(-1).route, `${route}/entries`, '换成新的以后从第一页重读');
  assert.doesNotMatch(f.text(), /这份文件换过或者不在了/);
  await f.reply({ entries: [externalEntry('fresh')], skipped: 0, truncated: false, updatedAt: when, nextCursor: null });
  assert.deepEqual(cardIds(f.root), ['fresh'], '旧页的行不和新快照的行混在一起');
});

test('8–10: a present but empty file is not missing; warnings do not leak between sections', async t => {
  const f = await fixture(t, { summary: { state: 'present', updatedAt: when, stale: true } }, MemoryExternalEntries);
  assert.equal(f.calls.at(-1).route, `${route}/entries`, '第一页不带参数');
  await f.reply({ entries: [], skipped: 2, truncated: true, updatedAt: when, nextCursor: null });
  const entryBody = f.text();
  assert.match(entryBody, /条目很久没更新.*上次更新：.*最后更新：.*只读，要改请回原来的库。/);
  assert.match(entryBody, /有 2 行条目没读懂，已跳过。.*其他条目照常显示。要修请让小机检查外部库导出的条目。.*条目太多，只显示了前面一部分。.*条目快照里还没有条目。/);
  const recallBody = (await show(t, h(MemoryExternalRecalls, { report: { rounds: [], skipped: 1 } }))).textContent;
  assert.match(recallBody, /最近的记录在上，展开看这一轮浮了什么。.*有 1 行召回记录没读懂，已跳过。.*还没有召回记录：小机接好以后，你每说一句话这里会多一轮。/);
  assert.doesNotMatch(recallBody, /条目很久没更新/);
  assert.doesNotMatch(entryBody + recallBody, forbidden);
});

test('10: external recall renders raw reasons as text, clips long input and keeps non-error rounds intact', async t => {
  const round = { id: 'r', at: when, windowId: null, windowName: null, messageExcerpt: '刚说的话', mode: 'external', surfaced: [{ entryId: 'r', title: null, why: null, hits: [] }, { entryId: 'r', title: '第二条', hits: [], why: '🧪'.repeat(200) + 'cut' }], blocked: [{ entryId: 'r', title: '没浮的', reason: 'external', why: '<b>原样的原因</b>' }] };
  const card = await show(t, h(MemoryRecallRound, { round, expanded: true })), body = card.textContent;
  assert.match(body, /浮了 2 \/ 候选 3.*外部记忆库.*快照里没有这条.*外部记忆库没写原因.*<b>原样的原因<\/b>/);
  assert.doesNotMatch(body, /意思相近|其他（external）|cut/);
  assert.ok(body.includes('🧪'.repeat(200))); assert.ok(!card.querySelector('.memory-recall-candidates b'), 'the reason is text');
  const failed = (await show(t, h(MemoryRecallRound, { round: { ...round, surfaced: [], blocked: [], error: '库打不开', errorCode: 'external_error' }, expanded: true }))).textContent;
  assert.match(failed, /召回出错.*这一轮出错了：库打不开。没放进旧事，聊天照常。/);
  assert.doesNotMatch(failed, /浮了 0/);
});

test('no polling: both external sections and inner switches stay put through 10 fresh workspaces objects and two fake minutes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const still = async (f, rerender) => {
    const before = f.routes();
    for (let i = 0; i < 10; ++i) { await rerender(); await act(async () => { t.mock.timers.tick(120_000); }); await settled(); }
    assert.deepEqual(f.routes(), before);
  };
  const fresh = f => () => f.update({ workspaces: [{ id: 'companion', windows: [] }] });
  const f = await fixture(t);
  await f.reply(summary(true, 'present', 'present'));
  assert.deepEqual(f.pageRoutes(), [route]);
  await still(f, fresh(f));
  assert.deepEqual(f.pageRoutes(), [route], '页面只读摘要，换新的 workspaces 对象不重读');
  await f.press('召回监控'); await f.reply({ rounds: [] }); await still(f, fresh(f));
  assert.deepEqual(f.pageRoutes(), [route, `${route}/recall-log?limit=50`]);
  const entries = await entriesFixture(t);
  await entries.reply({ entries: [], skipped: 0, truncated: false, updatedAt: when, nextCursor: null });
  await still(entries, () => entries.update({ summary: { state: 'present', updatedAt: when, stale: false } }));
  assert.deepEqual(entries.routes(), [`${route}/entries`], '换成新的 summary 对象也不重读第一页');
  const list = await fixture(t, { workspaces: [{ id: 'companion', windows: [] }], agents: {} }, MemoryLibraryPage);
  assert.deepEqual(list.routes().filter(path => path.endsWith('/memory-switches') || path === route), ['/api/workspaces/companion/memory-switches', route]);
  await settled(() => { list.calls.find(call => call.route === route).resolve(summary(false)); list.calls.find(call => call.route.endsWith('/memory-switches')).resolve({ library: true, recall: true }); });
  await still(list, fresh(list));
});
