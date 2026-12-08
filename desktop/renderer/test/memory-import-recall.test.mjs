import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, all, button, click, dispatch, evaluateTogether, failOnConsoleErrors, load, mount, settled, type } from './dom-harness.mjs';

const h = React.createElement;
const [{ default: MemoryImport }, { readAttachmentLimits }] = evaluateTogether('MemoryImport.jsx', 'attachmentLimits.js');
const MemoryImportResults = load('MemoryImportResults.jsx'), MemoryRecall = load('MemoryRecall.jsx'), MemoryRecallRound = load('MemoryRecallRound.jsx');
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const fail = (status, code, message = '后台的人话') => Object.assign(Error(message), { status, code });
const result = () => ({ results: [{ index: 0, content: '一起去看银河', title: null, triggers: ['银河'], result: 'inserted', status: 'review', reviewReason: 'not_callable', code: null, detail: null, id: 9 }], skipped: [], counts: { inserted: 1, review: 1, duplicate: 0, rejected: 0, skipped: 0 } });
const round = (id, patch = {}) => ({ id, at: `2026-11-${String(id).padStart(2, '0')}T10:00:00Z`, windowId: 'sample', windowName: '样张小机', messageId: 20, messageExcerpt: '还记得银河吗', mode: 'keys', surfaced: [{ entryId: 1, title: '一起看银河', focus: '星空', hits: [{ kind: 'trigger', word: '银河' }, { kind: 'long_alias', word: '那次一起看银河' }] }], blocked: [{ entryId: 2, title: '另一次看银河', reason: 'per_turn_limit', word: '银河' }], ...patch });

failOnConsoleErrors();

const results = root => root.querySelector('.memory-import-results');
const alerts = root => all(root, '[role="alert"]').length;
const show = async (t, element) => { const view = await mount(element); t.after(view.unmount); await settled(); return view.container; };

async function fixture(t, state = {}) {
  const calls = [], locks = [], copies = [];
  const client = { api: async (route, options = {}) => {
    calls.push({ route, ...options });
    if (route === '/api/memory/import-prompt') return state.prompt ? state.prompt() : { prompt: '只从后台来的提示词，界面不另抄一份。' };
    if (route === '/api/attachments/limits') return state.limit ? state.limit() : { count: 10, requestBytes: 4096 };
    return state.run ? state.run(route, options) : result();
  } };
  t.mock.method(navigator.clipboard, 'writeText', async value => { copies.push(value); if (state.copy) await state.copy(); });
  let opened = 0, props = { client, workspaceId: 'companion', connected: true, onBusy: value => locks.push(value), onOpenReview: () => opened++ };
  const view = await mount(h(MemoryImport, props)); t.after(view.unmount); await settled();
  const root = view.container;
  const list = () => root.querySelector('#memory-import-list');
  const change = value => type(list(), value);
  const press = async label => { await click(button(root, label)); await settled(); };
  const file = async value => {
    const input = root.querySelector('input[type="file"]');
    Object.defineProperty(input, 'files', { configurable: true, value: value ? [value] : [] });
    await dispatch(input, new Event('change', { bubbles: true })); await settled();
  };
  const update = async next => { props = { ...props, ...next }; await view.rerender(h(MemoryImport, props)); await settled(); };
  const posts = () => calls.filter(call => call.method === 'POST').length;
  return { root, client, state, calls, locks, copies, list, change, press, file, update, posts, opened: () => opened };
}

test('only the backend prompt is shown and fake clipboard writes are verified, failed copies stay retryable', async t => {
  const f = await fixture(t);
  assert.equal(f.calls[0].route, '/api/memory/import-prompt'); assert.equal(f.calls[0].cache, 'no-store');
  assert.equal(f.root.querySelector('#memory-import-prompt').readOnly, true);
  await f.press('复制'); assert.deepEqual(f.copies, ['只从后台来的提示词，界面不另抄一份。']); assert.match(f.root.textContent, /已复制/);
  const pending = deferred(); f.state.copy = () => pending.promise;
  const copy = button(f.root, '复制');
  await act(async () => { copy.click(); copy.click(); }); assert.equal(f.copies.length, 2);
  await settled(() => pending.reject(Error('denied'))); assert.match(f.root.textContent, /没复制上：剪贴板暂时不可用。可以选中上面的提示词手动复制。/); assert.doesNotMatch(f.root.textContent, /已复制/);
  assert.equal(button(f.root, '复制').disabled, false);
});

test('preview is dryRun, import uses the exact previewed snapshot without dryRun and duplicate clicks are locked', async t => {
  const f = await fixture(t), value = '- 2026-11-01 一起去看银河 ⟨银河⟩\n'; await f.change(value);
  assert.equal(button(f.root, '导入').disabled, true); await f.press('导入'); assert.equal(f.posts(), 0);
  await f.press('预览');
  assert.deepEqual(f.calls.at(-1).body, { format: 'list', text: value, dryRun: true }); assert.equal(f.calls.at(-1).route, '/api/workspaces/companion/memory/import');
  assert.equal(results(f.root).getAttribute('aria-label'), '预览结果');
  const pending = deferred(); f.state.run = () => pending.promise;
  const commit = button(f.root, '导入');
  await act(async () => { commit.click(); commit.click(); }); assert.equal(f.posts(), 2); assert.equal(button(f.root, '预览').disabled, true);
  assert.deepEqual(f.calls.at(-1).body, { format: 'list', text: value });
  assert.equal(f.list().disabled, true); await f.change('不能在写入中偷偷改另一份'); assert.equal(f.list().value, value);
  await settled(() => pending.resolve(result())); assert.equal(results(f.root).getAttribute('aria-label'), '导入结果');
  assert.equal(button(f.root, '导入').disabled, true); await f.press('查看待审条目'); assert.equal(f.opened(), 1);
  assert.deepEqual(f.locks, [true, false, true, false]);
});

test('editing and source changes invalidate preview without losing each source draft', async t => {
  const f = await fixture(t); await f.change('- 清单A'); await f.press('预览');
  await f.change('- 清单B'); assert.ok(!results(f.root), 'an edit drops the preview'); assert.equal(button(f.root, '导入').disabled, true);
  await f.press('导入'); assert.equal(f.posts(), 1);
  await f.press('酒馆世界书'); const picker = f.root.querySelector('input[type="file"]'); assert.equal(picker.accept, '.json,application/json'); assert.equal(picker.multiple, false);
  const raw = '{"entries":{"1":{"content":"银河","key":["银河"]}}}';
  await f.file(new File([raw], '手写世界书.json', { type: 'application/json' })); await f.press('预览'); assert.deepEqual(f.calls.at(-1).body, { format: 'worldbook', text: raw, dryRun: true });
  await f.press('让原来的小机列清单'); assert.equal(f.list().value, '- 清单B'); assert.ok(!results(f.root), 'switching source drops the preview');
  await f.press('酒馆世界书'); assert.match(f.root.textContent, /手写世界书.json/); assert.equal(button(f.root, '导入').disabled, true);
});

for (const [status, code, expected] of [[422, 'unknown_format', '酒馆世界书请到「酒馆世界书」那档'], [413, 'REQUEST_TOO_LARGE', '文件太大'], [409, 'archive_not_ready', '原话库还没准备好'], [409, 'home_required', '原话住在家那台'], [409, 'not_local', '不在这台电脑上'], [422, 'too_many_items', '后台的人话']]) test(`import ${status}/${code} preserves text, releases the lock and says ${expected}`, async t => {
  const f = await fixture(t); await f.change('- 留着这份清单'); f.state.run = () => { throw fail(status, code, status === 413 ? '附件太大' : code === 'unknown_format' ? '认不出这份文件，酒馆世界书请到「酒馆世界书」那档。' : '后台的人话'); };
  await f.press('预览'); assert.ok(f.root.textContent.includes(expected)); assert.doesNotMatch(f.root.textContent, /附件太大/);
  assert.equal(f.list().value, '- 留着这份清单'); assert.equal(button(f.root, '预览').disabled, false); assert.equal(button(f.root, '导入').disabled, true);
  f.state.run = null; await f.press('预览'); assert.ok(results(f.root), 'retry shows the preview');
});

test('list picker shares the device attachment limits with existing consumers across workspaces', async t => {
  const f = await fixture(t), reads = () => f.calls.filter(call => call.route === '/api/attachments/limits');
  assert.equal(reads().length, 1);
  assert.equal((await readAttachmentLimits(f.client)).requestBytes, 4096);
  await f.update({ workspaceId: 'new' });
  assert.equal(reads().length, 1);
  assert.equal(button(f.root, '选择 .md / .txt / .json / .jsonl 文件').disabled, false);
});

test('list file selection replaces the text, names md and jsonl files and previews as list; a new file invalidates the snapshot', async t => {
  const f = await fixture(t);
  assert.match(f.root.querySelector('input[type="file"]').accept, /\.md,\.txt,\.json,\.jsonl/);
  await f.change('原来手贴的字');
  for (const [name, text] of [['旧记忆.md', '- 一起去看银河 ⟨银河⟩\n'], ['条目.jsonl', '{"content":"一起去看银河","triggers":["银河"]}\n']]) {
    await f.file(new File([text], name));
    assert.equal(f.list().value, text); assert.ok(f.root.textContent.includes(name));
    assert.equal(button(f.root, '导入').disabled, true); assert.ok(!results(f.root));
    await f.press('预览'); assert.deepEqual(f.calls.at(-1).body, { format: 'list', text, dryRun: true });
    assert.equal(button(f.root, '导入').disabled, false);
  }
  await f.file(new File(['- 新一份清单'], '新清单.txt'));
  assert.equal(button(f.root, '导入').disabled, true); assert.ok(!results(f.root));
  await f.press('导入'); assert.equal(f.posts(), 2);
});

test('oversize list files and escaped request bodies are refused locally without any request or stale preview', async t => {
  const f = await fixture(t); await f.change('- 原来的清单'); await f.press('预览');
  const calls = f.calls.length;
  await f.file({ name: '太大.txt', size: 4097, text: () => { assert.fail('oversize file must not be read'); } });
  assert.match(f.root.textContent, /文件太大/); assert.equal(f.calls.length, calls);
  assert.equal(f.list().value, '- 原来的清单'); assert.equal(button(f.root, '导入').disabled, true); assert.ok(!results(f.root));
  await f.file(new File(['\t'.repeat(2048)], '转义后太大.txt'));
  assert.match(f.root.textContent, /文件太大/); assert.equal(f.calls.length, calls); assert.equal(f.list().value, '- 原来的清单');
});

test('list file reads lock source switching and discard old workspace or disconnected replies; read failures keep the text', async t => {
  const f = await fixture(t); await f.file(new File(['- 银河'], '清单.md'));
  await f.file({ name: '坏.txt', text: async () => { throw Error('unreadable'); } });
  assert.match(f.root.textContent, /读不了这份文件，请重新选择。/); assert.equal(f.list().value, '- 银河');
  for (const next of [{ workspaceId: 'new' }, { connected: false }]) {
    const pending = deferred(); await f.file({ name: '旧连接.txt', size: 10, text: () => pending.promise });
    assert.equal(button(f.root, '酒馆世界书').disabled, true);
    await f.update(next); await settled(() => pending.resolve('- 旧连接里的字'));
    assert.equal(f.list().value, '- 银河'); assert.doesNotMatch(f.root.textContent, /旧连接.txt/);
  }
});

test('list file limit read failure can retry, while manual preview and the worldbook picker keep working', async t => {
  const f = await fixture(t, { limit: () => { throw Error('unavailable'); } });
  assert.match(f.root.textContent, /文件大小限制读不到，请重试。/);
  assert.equal(button(f.root, '选择 .md / .txt / .json / .jsonl 文件').disabled, true);
  await f.change('- 手贴仍能预览'); await f.press('预览'); assert.equal(f.posts(), 1);
  f.state.limit = null; await f.press('重试文件选择');
  assert.equal(button(f.root, '选择 .md / .txt / .json / .jsonl 文件').disabled, false);
  await f.press('酒馆世界书'); assert.equal(button(f.root, '选择 .json 文件').disabled, false);
  f.state.run = () => { throw fail(422, 'unknown_format', '世界书后台的原话'); };
  await f.file(new File(['{}'], '坏世界书.json')); await f.press('预览'); assert.match(f.root.textContent, /认不出这份文件的格式/);
});

test('list file picker retries incomplete request limits through the shared reader and caches recovery', async t => {
  const f = await fixture(t, { limit: () => ({ count: 3 }) });
  const reads = () => f.calls.filter(call => call.route === '/api/attachments/limits');
  assert.match(f.root.textContent, /文件大小限制读不到，请重试。/);
  assert.equal(button(f.root, '选择 .md / .txt / .json / .jsonl 文件').disabled, true); assert.equal(reads().length, 1);
  f.state.limit = null; await f.press('重试文件选择');
  assert.equal(reads().length, 2); assert.equal(button(f.root, '选择 .md / .txt / .json / .jsonl 文件').disabled, false);
  assert.equal((await readAttachmentLimits(f.client)).requestBytes, 4096); assert.equal(reads().length, 2);
});

test('a failed actual import keeps the draft and preview for explicit retry, no automatic write', async t => {
  const f = await fixture(t); await f.change('- 银河'); await f.press('预览');
  f.state.run = () => { throw fail(500, 'internal'); }; await f.press('导入');
  assert.equal(f.posts(), 2); assert.equal(results(f.root).getAttribute('aria-label'), '预览结果'); assert.equal(f.list().value, '- 银河'); assert.equal(button(f.root, '导入').disabled, false); assert.ok(!button(f.root, '查看待审条目'), 'nothing was imported');
});

test('file cancellation and read failure do not pretend a new file loaded; old requests cannot populate the next workspace', async t => {
  const f = await fixture(t); await f.press('酒馆世界书'); await f.file(new File(['{"entries":[]}'], '已有.json'));
  await f.file(null); assert.match(f.root.textContent, /已有.json/);
  await f.file({ name: '坏.json', text: async () => { throw Error('unreadable'); } }); assert.match(f.root.textContent, /读不了这份文件/); assert.match(f.root.textContent, /已有.json/); assert.doesNotMatch(f.root.textContent, /坏.json/);
  const pending = deferred(); await f.file({ name: '晚到.json', text: () => pending.promise });
  assert.equal(button(f.root, '酒馆世界书').disabled, true);
  await f.update({ workspaceId: 'new' }); await settled(() => pending.resolve('old text')); assert.doesNotMatch(f.root.textContent, /晚到.json/);
});

test('late preview and prompt responses cannot affect another connection and cleanup aborts requests', async t => {
  const f = await fixture(t), pending = deferred(); await f.change('- 银河'); f.state.run = () => pending.promise;
  await click(button(f.root, '预览')); const signal = f.calls.at(-1).signal;
  await f.update({ connected: false }); assert.equal(signal.aborted, true); await settled(() => pending.resolve(result()));
  assert.ok(!results(f.root), 'a late preview is dropped'); assert.equal(button(f.root, '预览').disabled, true); assert.equal(f.list().value, '- 银河');
  assert.equal(alerts(f.root), 1);
  const old = deferred(); f.state.prompt = () => old.promise; await f.update({ connected: true });
  f.state.prompt = () => ({ prompt: '新连接的提示词' }); await f.update({ workspaceId: 'new' }); await settled(() => old.resolve({ prompt: '过期提示词' }));
  assert.equal(f.root.querySelector('#memory-import-prompt').value, '新连接的提示词');
  await f.press('酒馆世界书'); await f.update({ connected: false });
  assert.equal(alerts(f.root), 1);
});

test('preview results show review inside inserted counts, human reasons, 80 code points and untrusted text only', async t => {
  const base = result();
  base.counts = { inserted: 2, review: 1, duplicate: 1, rejected: 2, skipped: 4 };
  base.results.push({ index: 1, content: '<img src=x onerror=evil()>'.repeat(10), triggers: [], result: 'rejected', code: 'too_long' }, { index: 2, content: '相似', triggers: ['银河'], result: 'inserted', status: 'review', reviewReason: 'similar:1' }, { index: 3, content: '重复', triggers: [], result: 'duplicate', status: null, reviewReason: null, code: null, detail: null, id: 9 }, { index: 4, content: '未知拒因', triggers: [], result: 'rejected', code: 'new_code', detail: '后台原样解释' });
  base.skipped = [{ index: 0, reason: 'disabled' }, { index: 1, reason: 'regex_key' }, { line: 2, reason: 'content_required' }, { line: 3, reason: 'invalid_json' }];
  const preview = await show(t, h(MemoryImportResults, { result: base, imported: false })), imported = await show(t, h(MemoryImportResults, { result: base, imported: true }));
  for (const root of [preview, imported]) assert.match(root.querySelector('[data-result="duplicate"]').textContent, /已经有了 · 一字不差，已经有了/);
  const text = preview.textContent;
  assert.match(text, /会写入 2 · 其中待审 1/); assert.match(text, /触发词都太常用，靠触发词叫不出来/); assert.match(text, /跟已有的一条很像/); assert.match(text, /正文太长（超过 2000 字）/); assert.match(text, /世界书里关着的/); assert.match(text, /正则钥匙用不了，丢掉了/); assert.match(text, /后台原样解释/); assert.match(text, /第 2 行 · 缺少正文或正文为空/); assert.match(text, /第 3 行 · 这一行不是完整的 JSON/);
  const row = all(preview, '.memory-import-row')[1]; assert.equal(Array.from(row.querySelector('p').textContent).length, 80);
  assert.ok(!preview.querySelector('img'), 'imported text is never markup'); assert.match(text, /<img src=x onerror=evil\(\)>/); assert.match(imported.textContent, /已写入 2/);
});

test('recall cards show hits, nullable deletion/retraction, modes, scores and raw without trusting markup', async t => {
  const value = round(1, { mode: 'keys+vector', messageExcerpt: null, raw: [{ messageId: 30, at: '2026-10-01T00:00:00Z', speaker: '她', score: 0.4312, excerpt: null }, { messageId: 31, at: '2026-10-01T00:00:00Z', speaker: '小机', score: 0, excerpt: '<script>文字不是代码</script>' }] });
  value.surfaced[0].score = 0.877; value.blocked[0] = { entryId: 3, title: null, focus: null, score: null, reason: 'future_reason' };
  const card = await show(t, h(MemoryRecallRound, { round: value, expanded: true })), text = card.textContent;
  assert.match(text, /浮了 1 \/ 候选 2 · 原话 2 段/); assert.match(text, /这句已撤回/); assert.match(text, /这条已删/); assert.match(text, /触发词＋向量/); assert.match(text, /分数 0.88/); assert.match(text, /触发词：银河 · 长别名：那次一起看银河/); assert.match(text, /其他（future_reason）/); assert.match(text, /分数 0.43/); assert.match(text, /分数 0.00/); assert.match(text, /<script>文字不是代码<\/script>/); assert.ok(!card.querySelector('script'), 'raw text is never markup');
  assert.match((await show(t, h(MemoryRecallRound, { round: round(1, { surfaced: [{ entryId: 1, title: '只有意思相近', hits: [], score: 0.7 }] }), expanded: true }))).textContent, /意思相近（向量）/);
  const bare = round(1); delete bare.mode; assert.doesNotMatch((await show(t, h(MemoryRecallRound, { round: bare, expanded: false }))).textContent, /只靠触发词|分数|这一段已经浮过/);
});

for (const [reason, expected] of [['already_surfaced', '这一段已经浮过'], ['cooldown', '半小时内浮过别的，没提旧事先不浮'], ['shared_word', '好几条共用这个词，分不清是哪条'], ['per_turn_limit', '一句只浮一条，挑了别的'], ['below_threshold', '打分没过线'], ['anti_trigger', '你这句里有反触发词'], ['rerank_limit', '一句中的太多，没轮上打分']]) test(`recall blocked ${reason} has a human reason`, async t => {
  assert.ok((await show(t, h(MemoryRecallRound, { round: round(1, { blocked: [{ entryId: 2, title: '挡住的', reason }] }), expanded: true }))).textContent.includes(expected));
});

test('recall reads 50 via the current workspace, sorts newest first, expands one round, refreshes and rejects stale reads', async t => {
  const calls = [], state = { read: () => ({ rounds: [round(1), round(3)] }) }, client = { api: async (route, options) => { calls.push({ route, ...options }); return state.read(); } };
  let props = { client, workspaceId: 'companion/space', connected: true };
  const view = await mount(h(MemoryRecall, props)); t.after(view.unmount); await settled();
  const root = view.container, update = async next => { props = { ...props, ...next }; await view.rerender(h(MemoryRecall, props)); await settled(); };
  const cards = () => all(root, '.memory-recall-round'), toggle = async index => { await click(cards()[index].querySelector('.memory-entry-open')); await settled(); };
  const expanded = index => cards()[index].querySelector('.memory-entry-open').getAttribute('aria-expanded');
  assert.equal(calls[0].route, '/api/workspaces/companion%2Fspace/memory/recall-log?limit=50'); assert.equal(calls[0].cache, 'no-store'); assert.deepEqual(cards().map(node => node.dataset.roundId), ['3', '1']);
  await toggle(0); assert.equal(expanded(0), 'true'); await toggle(1); assert.equal(expanded(0), 'false'); assert.equal(expanded(1), 'true');
  const old = deferred(); state.read = () => old.promise; await click(button(root, '刷新')); const signal = calls.at(-1).signal;
  state.read = () => ({ rounds: [] }); await update({ workspaceId: 'new' }); assert.equal(signal.aborted, true); await settled(() => old.resolve({ rounds: [round(5)] })); assert.equal(cards().length, 0); assert.match(root.textContent, /还没有召回记录：你跟陪伴小机说话/);
  state.read = () => { throw fail(409, 'home_required'); }; await click(button(root, '刷新')); await settled(); assert.match(root.textContent, /原话住在家那台/); assert.doesNotMatch(root.textContent, /还没有召回记录/);
  state.read = () => ({ rounds: [round(2)] }); await click(button(root, '重试')); await settled(); assert.equal(cards().length, 1);
  await update({ connected: false }); assert.match(root.textContent, /暂时连不上记忆库/); assert.equal(button(root, '刷新').disabled, true);
});
