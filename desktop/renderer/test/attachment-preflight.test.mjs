import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { all, button, click, dispatch, failOnConsoleErrors, load, mount, replaceGlobal, settled, submit, type } from './dom-harness.mjs';
import { appHarness } from './app-harness.mjs';
import { readAttachmentLimits, takeAttachmentFiles } from '../src/attachmentLimits.js';
import { attachmentSize, shrinkAttachment } from '../src/attachmentShrink.js';

failOnConsoleErrors();
const withData = (name, key, value) => { const event = new Event(name, { bubbles: true, cancelable: true }); Object.defineProperty(event, key, { value }); return event; };
const paste = (files, text = '') => withData('paste', 'clipboardData', { files, getData: () => text });
const dragEvent = (name, transfer) => withData(name, 'dataTransfer', transfer);
async function pick(input, files) {
  Object.defineProperty(input, 'files', { configurable: true, value: files });
  await dispatch(input, new Event('change', { bubbles: true }));
}
const draftCards = ['.desktop-private-attachments', '.mobile-private-attachments', '.composer-stack', 'form.mobile-composer'].map(shelf => `${shelf} .attachment-card`).join(', ');
const cardName = card => card.getAttribute('aria-description').split(' · ')[0];

async function app(t, mobile, limits, { chat = () => Response.json({ ok: true }) } = {}) {
  const sent = [];
  const reply = async ({ route, options }) => {
    if (route === '/api/attachments/limits') return limits ? Response.json(limits) : Response.json({ error: 'not found' }, { status: 404 });
    if (route === '/api/agent/x/commands') return Response.json([]);
    if ((route === '/api/agent/x/chat' || route === '/api/group/chat') && options.method === 'POST') { sent.push({ route, body: JSON.parse(options.body) }); return chat(route); }
  };
  const device = mobile ? 'home' : 'local';
  if (mobile) { window.happyDOM.settings.device.prefersReducedMotion = 'reduce'; t.after(() => { window.happyDOM.settings.device.prefersReducedMotion = 'no-preference'; }); }
  const h = await appHarness(t, { mobile, reply, statuses: { [device]: { capabilities: { slashCommands: true } } } });
  t.after(() => localStorage.clear());
  const page = () => mobile ? h.root.querySelector('.mnav-current') : h.app('local');
  const press = async label => { await click(button(page(), label)); await h.settle(); };
  if (mobile) await press('home window'); else await h.chooseWindow('local');
  const terminal = () => page().querySelector('section.terminal-board');
  const composer = () => terminal() || page();
  const field = () => composer().querySelector(terminal() ? 'textarea[aria-label="Terminal message"]' : mobile ? 'textarea[aria-label="消息"]' : 'textarea[aria-label="Message"]');
  const form = () => field().closest('form');
  const drafts = () => terminal() ? all(terminal(), 'ul.board-attachments li').map(item => item.textContent.replace(/^· /, '')) : all(page(), draftCards).map(cardName);
  const picker = () => page().querySelector(mobile ? 'input[type="file"][aria-label="选择附件"]' : '.composer-stack input[type="file"]');
  const notice = () => terminal() ? terminal().querySelector('.board-attachment-notice')?.textContent : page().querySelector(mobile ? 'form.mobile-composer [role="alert"], form.mobile-composer .mobile-attachment-notice[role="status"]' : '.composer-stack p.attachment-notice[role="status"]')?.textContent;
  const alert = () => page().querySelector('form.mobile-composer [role="alert"]')?.textContent;
  const send = async () => {
    const before = sent.length;
    if (terminal()) await submit(form()); else await click(button(form(), mobile ? '发送' : 'Send message'));
    for (let i = 0; i < 100 && sent.length === before; i++) await settled();
    await h.settle();
  };
  return { ...h, sent, page, terminal, field, form, drafts, picker, notice, alert, send,
    async add(files) { await pick(picker(), files); await h.settle(); return notice(); },
    async remove(name) { await click(button(page(), `移除 ${name}`)); await h.settle(); },
    async switchBoard(on) { if (mobile) await press('窗口菜单'); await press(mobile ? (on ? '终端看板' : '回到对话') : (on ? '切换到终端' : '回到对话')); },
    async group() {
      if (mobile) {
        await press('返回小机列表'); await press('group');
        await click(all(page(), 'button').find(node => node.textContent.startsWith('工单群'))); await h.settle();
      } else {
        await press('group');
        await click(page().querySelector('button.session')); await h.settle();
      }
    },
    async offline() {
      if (!mobile) { await h.state('local', 'offline'); return; }
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }); t.after(() => { delete document.visibilityState; });
      await dispatch(document, new Event('visibilitychange')); await h.settle();
    },
  };
}
const files = n => Array.from({ length: n }, (_, i) => new File([String(i)], `file-${i}.txt`, { type: 'text/plain' }));

for (const mobile of [false, true]) test(`${mobile ? 'mobile' : 'desktop'} terminal paste/drop share the chat draft, limit and send snapshot`, async t => {
  replaceGlobal(t, 'Image', class { set src(_value) { queueMicrotask(() => this.onerror?.(new Error('fixture image has no decoder'))); } });
  const a = await app(t, mobile, { count: 10 });
  await a.switchBoard(true);
  const image = new File(['pixels'], 'paste.png', { type: 'image/png' });
  const plain = await dispatch(a.field(), paste([], 'ordinary')); assert.equal(plain.defaultPrevented, false);
  await type(a.field(), 'before after'); await a.settle();
  a.field().setSelectionRange(7, 7);
  const mixed = await dispatch(a.field(), paste([image], 'pasted ')); await a.settle();
  assert.equal(mixed.defaultPrevented, true); assert.equal(a.field().value, 'before pasted after');
  assert.deepEqual(a.drafts(), ['paste.png']);
  const transfer = { types: ['Files'], files: [new File(['first drop'], 'file-0.txt', { type: 'text/plain' })], dropEffect: 'none' };
  await dispatch(a.form(), dragEvent('dragenter', transfer)); await dispatch(a.form(), dragEvent('dragover', transfer));
  assert.equal(transfer.dropEffect, 'copy'); assert.match(a.form().className, /drag-active/);
  await dispatch(a.form(), dragEvent('drop', transfer)); await a.settle(); assert.doesNotMatch(a.form().className, /drag-active/);
  assert.equal(a.drafts().length, 2);
  await a.switchBoard(false); assert.deepEqual(a.drafts(), ['paste.png', 'file-0.txt']); await a.switchBoard(true);
  await dispatch(a.form(), dragEvent('drop', { files: files(9), types: ['Files'] })); await a.settle();
  assert.equal(a.drafts().length, 10); assert.match(a.terminal().textContent, /这次加了 8 个，1 个没加/);
  await dispatch(a.field(), paste([image])); await a.settle(); assert.equal(a.drafts().length, 10); assert.match(a.terminal().textContent, /先发掉或删掉几个/);
  for (const value of mobile ? ['/usage'] : ['!pwd', '/usage']) {
    await type(a.field(), value); await a.settle();
    await dispatch(a.field(), paste([image], 'not command text')); await a.settle();
    assert.equal(a.field().value, value); assert.equal(a.drafts().length, 10); assert.match(a.terminal().textContent, /命令不带附件/);
    await dispatch(a.form(), dragEvent('drop', transfer)); await a.settle(); assert.equal(a.drafts().length, 10); assert.match(a.terminal().textContent, /命令不带附件/);
  }
  await type(a.field(), 'send these'); await a.settle();
  const draft = a.drafts();
  await a.send();
  assert.equal(a.sent.length, 1); assert.equal(a.sent[0].route, '/api/agent/x/chat'); assert.equal(a.sent[0].body.message, 'send these'); assert.deepEqual(a.sent[0].body.attachments.map(file => file.name), draft);
  assert.deepEqual(a.sent[0].body.attachments.map(file => atob(file.data)), ['pixels', 'first drop', '0', '1', '2', '3', '4', '5', '6', '7']);
  assert.equal(a.drafts().length, 0);
  await dispatch(a.form(), dragEvent('drop', { files: files(3), types: ['Files'] })); await a.settle();
  assert.equal(a.drafts().length, 3); assert.match(a.terminal().textContent, /已添加 3 个附件/);
  await click(all(a.terminal(), 'button').find(node => node.getAttribute('aria-label')?.startsWith('移除 '))); await a.settle();
  assert.equal(a.drafts().length, 2); assert.doesNotMatch(a.terminal().textContent, /已添加 \d+ 个附件/);
  for (let i = 0; i < 2; i++) { await click(all(a.terminal(), 'button').find(node => node.getAttribute('aria-label')?.startsWith('移除 '))); await a.settle(); }
  await a.offline(); assert.equal(a.field().disabled, true);
  await dispatch(a.field(), paste([image])); await dispatch(a.form(), dragEvent('drop', transfer)); await a.settle(); assert.equal(a.drafts().length, 0);
});

for (const mobile of [false, true]) test(`${mobile ? 'mobile' : 'desktop'} private and group entries cap at the device count and report actual additions`, async t => {
  const a = await app(t, mobile, { count: 3 }, { chat: route => Response.json({ error: route === '/api/group/chat' ? 'group fixture refuses' : 'private fixture refuses' }, { status: 500 }) });
  for (const group of [false, true]) {
    if (group) await a.group();
    await a.add(files(2));
    const result = await a.add(files(3));
    assert.equal(a.drafts().length, 3);
    assert.equal(result, '一条最多 3 个，这次加了 1 个，2 个没加');
    if (mobile) assert.equal(a.alert(), result, 'a partly refused addition stays a red error on the phone');
    assert.equal(await a.add(files(1)), '一条最多 3 个，先发掉或删掉几个');
    if (mobile) assert.equal(a.alert(), '一条最多 3 个，先发掉或删掉几个', 'a refused addition stays a red error on the phone');
    const draft = a.drafts(), before = a.sent.length;
    await a.send();
    assert.equal(a.sent.length, before + 1); assert.equal(a.sent.at(-1).route, group ? '/api/group/chat' : '/api/agent/x/chat');
    assert.match(a.root.textContent, group ? /group fixture refuses/ : /private fixture refuses/);
    assert.deepEqual(a.drafts(), draft, 'a rejected send preserves the original draft');
    await a.remove(draft[0]);
    assert.equal(await a.add(files(1)), '已添加 3 个附件');
    if (mobile) assert.equal(a.alert(), undefined, 'a successful addition is not shown as an error');
    assert.equal(a.drafts().length, 3);
  }
});

for (const mobile of [false, true]) test(`${mobile ? 'mobile' : 'desktop'} unavailable limits admit thirty files in both rooms`, async t => {
  const a = await app(t, mobile, null);
  for (const group of [false, true]) {
    if (group) await a.group();
    assert.equal(await a.add(files(30)), '已添加 30 个附件');
    assert.equal(a.drafts().length, 30);
  }
});

for (const mobile of [false, true]) test(`${mobile ? 'mobile' : 'desktop'} composer counts the complete draft across three additions and clears the notice after removal`, async t => {
  const a = await app(t, mobile, { count: 10 });
  const pictures = Array.from({ length: 3 }, (_, i) => new File([String(i)], `image-${i}.png`, { type: 'image/png' }));
  const list = () => a.page().querySelector(mobile ? '.mobile-private-attachments .attachment-list' : '.desktop-private-attachments .attachment-list');
  const titles = () => all(a.page(), draftCards).map(card => card.getAttribute('aria-description')), sized = pictures.map(file => `${file.name} · 1 B`);
  await a.add(pictures); assert.match(a.notice(), /已添加 3 个附件/);
  assert.deepEqual(titles(), sized); assert.equal(a.sent.length, 0);
  const frame = mobile ? a.page().querySelector('.mobile-input-frame') : a.form();
  assert.ok(frame); assert.ok(list()); assert.equal((mobile ? a.form() : a.form().closest('.composer-stack')).querySelector('.attachment-card')?.outerHTML, undefined); assert.ok(frame.querySelector('textarea'));
  await click(button(list(), '移除 image-0.png')); await a.settle();
  assert.equal(a.drafts().length, 2); assert.equal(a.notice(), undefined);
  for (const name of a.drafts()) await a.remove(name);
  for (const picture of pictures) await a.add([picture]);
  assert.match(a.notice(), /已添加 3 个附件/, 'three separate additions must report the total, not the last addition');
  assert.deepEqual(titles(), sized); assert.equal(a.sent.length, 0);
});

test('mobile picker that cannot open is a red error, while a successful addition stays a grey status', async t => {
  const a = await app(t, true, { count: 3 });
  assert.equal(await a.add(files(1)), '已添加 1 个附件'); assert.equal(a.alert(), undefined);
  a.picker().showPicker = () => { throw Error('fixture picker unavailable'); };
  await click(button(a.form(), '添加图片或文件')); await a.settle();
  assert.equal(a.alert(), '附件选择器没能打开，请再点一次。');
  assert.ok(a.field().compareDocumentPosition(a.form().querySelector('[role="alert"]')) & Node.DOCUMENT_POSITION_FOLLOWING, 'the red error sits below the input, not between the previews and the input');
  assert.equal(a.form().querySelector('.mobile-attachment-notice'), null);
});

test('successful limits are cached by client, failed reads remain retryable and devices stay separate', async () => {
  const requests = [];
  const a = { api: async route => { requests.push(['A', route]); return { count: 3 }; } };
  const b = { api: async route => { requests.push(['B', route]); return { count: 10 }; } };
  const unknown = { api: async route => { requests.push(['old', route]); throw Error('404'); } };
  const [first, again, other] = await Promise.all([readAttachmentLimits(a), readAttachmentLimits(a), readAttachmentLimits(b)]);
  assert.equal(first.count, 3); assert.equal(again, first); assert.equal(other.count, 10);
  assert.equal(takeAttachmentFiles(0, files(11), other).files.length, 10);
  assert.equal(await readAttachmentLimits(unknown), null); assert.equal(await readAttachmentLimits(unknown), null);
  assert.deepEqual(requests, [['A', '/api/attachments/limits'], ['B', '/api/attachments/limits'], ['old', '/api/attachments/limits'], ['old', '/api/attachments/limits']]);
  for (const data of [{ count: 0 }, { count: -1 }, { count: '3' }, { count: 1.5 }, {}, null]) {
    const limits = await readAttachmentLimits({ api: async () => data });
    assert.equal(limits, null); assert.equal(takeAttachmentFiles(0, files(30), limits).files.length, 30);
  }
});

test('failed limit reads recover and successful responses remain cached', async () => {
  for (const first of [() => { throw Error('unavailable'); }, () => ({ count: 0 })]) {
    let requests = 0;
    const limits = { count: 3, requestBytes: 4096 };
    const client = { api: async () => { requests += 1; return requests === 1 ? first() : limits; } };
    assert.equal(await readAttachmentLimits(client), null); assert.equal(requests, 1);
    const [recovered, shared] = await Promise.all([readAttachmentLimits(client), readAttachmentLimits(client)]);
    assert.equal(recovered, limits); assert.equal(shared, limits); assert.equal(requests, 2);
    assert.equal(await readAttachmentLimits(client), limits); assert.equal(requests, 2);
  }
});

test('count-only limits stay cached for chat and explicit reload refreshes the shared reader', async () => {
  let requests = 0;
  const incomplete = { count: 3 }, limits = { count: 3, requestBytes: 4096 };
  const client = { api: async () => { requests += 1; return requests === 1 ? incomplete : limits; } };
  assert.equal(await readAttachmentLimits(client), incomplete);
  assert.equal(takeAttachmentFiles(0, files(30), incomplete).files.length, 3);
  assert.equal(await readAttachmentLimits(client), incomplete); assert.equal(requests, 1);
  const [recovered, shared] = await Promise.all([readAttachmentLimits(client, { reload: true }), readAttachmentLimits(client)]);
  assert.equal(recovered, limits); assert.equal(shared, limits); assert.equal(requests, 2);
  assert.equal(await readAttachmentLimits(client), limits); assert.equal(requests, 2);
});

test('real useCrew caches successful device limits across renders, adding files and reconnecting', async t => {
  const h = await appHarness(t, { reply: async ({ route }) => route === '/api/attachments/limits' ? Response.json({ count: 3 }) : undefined });
  t.after(() => localStorage.clear());
  const reads = () => h.requests.filter(request => request.route === '/api/attachments/limits');
  const choose = async id => { if (id === 'B') await h.selectDevice('B'); await h.chooseWindow(id); };
  for (const id of ['local', 'B']) await choose(id);
  assert.deepEqual(reads().map(request => request.id).sort(), ['B', 'local']);
  for (const id of ['local', 'B']) {
    await choose(id);
    const pane = h.app(id), input = pane.querySelector('.composer-stack input[type="file"]');
    await pick(input, files(30)); await h.settle();
    assert.equal(all(pane, '.desktop-private-attachments .attachment-card').length, 3);
    await h.state(id, 'offline'); await h.state(id, 'ready'); await choose(id);
  }
  assert.equal(reads().length, 2);
});

test('shrink sizes use the longest edge, round portrait dimensions and leave small images untouched', () => {
  assert.deepEqual(attachmentSize(4000, 3000), { width: 2000, height: 1500 });
  assert.deepEqual(attachmentSize(1000, 3000), { width: 667, height: 2000 });
  assert.equal(attachmentSize(2000, 2000), null);
  assert.equal(attachmentSize(800, 600), null);
  assert.deepEqual(attachmentSize(1, 9000), { width: 1, height: 2000 });
});

function imageIO({ width = 4000, height = 3000, type = 'image/jpeg', size = 100, fail } = {}) {
  const calls = [], blob = new Blob([new Uint8Array(size)], { type });
  const io = {
    read(file) { calls.push(['read', file]); if (fail === 'read') throw Error('read'); return 'blob:test'; },
    async decode(source) { calls.push(['decode', source]); if (fail === 'decode') throw Error('decode'); return { naturalWidth: width, naturalHeight: height }; },
    createCanvas() {
      if (fail === 'canvas') throw Error('canvas');
      return { getContext: () => ({ drawImage: (...args) => calls.push(['draw', ...args.slice(1)]) }),
        toBlob(done, mime) { calls.push(['encode', mime, this.width, this.height]); if (fail === 'encode') throw Error('encode'); done(fail === 'null' ? null : blob); },
      };
    },
    release: source => calls.push(['release', source]),
  };
  return { calls, io, blob };
}

for (const type of ['image/png', 'image/jpeg', 'image/webp']) test(`large ${type} shrinks before encoding with original MIME and releases its source`, async () => {
  const file = new File([new Uint8Array(1000)], 'original', { type }), h = imageIO({ type });
  assert.equal(await shrinkAttachment(file, h.io), h.blob);
  assert.deepEqual(h.calls.find(call => call[0] === 'draw'), ['draw', 0, 0, 2000, 1500]);
  assert.deepEqual(h.calls.find(call => call[0] === 'encode'), ['encode', type, 2000, 1500]);
  assert.deepEqual(h.calls.at(-1), ['release', 'blob:test']);
});

for (const [width, height] of [[2000, 2000], [800, 600]]) test(`${width}x${height} retains the original File without canvas encoding`, async () => {
  const file = new File([new Uint8Array(1000)], 'small.jpg', { type: 'image/jpeg' }), h = imageIO({ width, height });
  assert.equal(await shrinkAttachment(file, h.io), file);
  assert.equal(h.calls.some(call => ['draw', 'encode'].includes(call[0])), false);
  assert.deepEqual(h.calls.at(-1), ['release', 'blob:test']);
});

for (const type of ['image/gif', 'application/pdf', 'application/octet-stream']) test(`${type} is not even read by the shrinker`, async () => {
  const file = new File([new Uint8Array(1000)], 'original', { type }), h = imageIO({ type });
  assert.equal(await shrinkAttachment(file, h.io), file); assert.deepEqual(h.calls, []);
});

for (const options of [{ fail: 'read' }, { fail: 'decode' }, { fail: 'canvas' }, { fail: 'encode' }, { fail: 'null' }, { type: 'image/png' }, { size: 2000 }, { size: 1000 }]) test(`shrink fallback preserves original bytes: ${JSON.stringify(options)}`, async () => {
  const file = new File([new Uint8Array(1000).fill(17)], 'keep.jpg', { type: 'image/jpeg' }), h = imageIO(options);
  const output = await shrinkAttachment(file, h.io);
  assert.equal(output, file); assert.deepEqual(await output.arrayBuffer(), await file.arrayBuffer());
  if (options.fail !== 'read') assert.deepEqual(h.calls.at(-1), ['release', 'blob:test']);
});

for (const mobile of [false, true]) test(`${mobile ? 'mobile' : 'desktop'} composer reports the returned count on picker and paste`, async t => {
  const Composer = load(mobile ? '../mobile/MobileComposer.jsx' : 'Composer.jsx');
  const calls = [], notice = '一条最多 3 个，这次加了 1 个，2 个没加';
  const view = await mount(React.createElement(Composer, { value: '', attachments: [], attachmentsAllowed: true, connected: true, onChange() {}, onSend() {}, onAddFiles(incoming) { calls.push(incoming); return mobile ? { notice, refused: true } : notice; } }));
  t.after(view.unmount); await settled();
  const root = view.container;
  const shown = () => all(root, '[role="alert"], [role="status"]').some(node => node.textContent === notice && !node.classList.contains('sr-only'));
  const input = root.querySelector(mobile ? 'input[type="file"][aria-label="选择附件"]' : 'input[type="file"]');
  await pick(input, files(3));
  assert.ok(shown());
  await dispatch(root.querySelector('textarea'), paste(files(3)));
  assert.equal(calls.length, 2); assert.ok(root.textContent.includes(notice));
  if (mobile) await pick(input, [new File(['x'], 'x.png', { type: 'image/png' })]);
  else await dispatch(root.querySelector('form'), dragEvent('drop', { files: files(3) }));
  assert.equal(calls.length, 3); assert.ok(root.textContent.includes(notice));
});
