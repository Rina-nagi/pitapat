import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { all, button, click, dispatch, failOnConsoleErrors, load, mount, replaceGlobal, settled, submit } from './dom-harness.mjs';

failOnConsoleErrors();
const h = React.createElement;
const Composer = load('Composer.jsx'), TerminalBoard = load('TerminalBoard.jsx'), GroupConversation = load('GroupConversation.jsx');
const { default: ChatMessage, Attachment, AttachmentList } = load('Conversation.jsx', '*');
const { QuotedPathText } = load('MessageMarkdown.jsx', '*');

async function draw(t, Component, props) {
  const view = await mount(h(Component, props));
  t.after(view.unmount); await settled();
  const root = view.container;
  return {
    root, unmount: view.unmount,
    text: () => root.textContent,
    button: label => button(root, label),
    async update(next) { props = { ...props, ...next }; await view.rerender(h(Component, props)); await settled(); },
  };
}
const picture = new File(['pixels'], 'photo.png', { type: 'image/png' }), documentFile = new File(['hello'], 'notes.txt', { type: 'text/plain' });
const withData = (name, key, value) => { const event = new Event(name, { bubbles: true, cancelable: true }); Object.defineProperty(event, key, { value }); return event; };
const paste = (files, text = '') => withData('paste', 'clipboardData', { files, getData: () => text });
const dragEvent = (name, transfer) => withData(name, 'dataTransfer', transfer);
const drop = (files, types = ['Files']) => dragEvent('drop', { files, types });
async function pick(input, files) {
  let value = 'selected';
  Object.defineProperty(input, 'files', { configurable: true, value: files });
  Object.defineProperty(input, 'value', { configurable: true, get: () => value, set: next => { value = next; } });
  await dispatch(input, new Event('change', { bubbles: true }));
  return value;
}
async function composer(t, extra = {}) {
  const files = [], changes = [], removed = []; let sent = 0;
  const view = await draw(t, Composer, { value: '', attachmentsAllowed: true, attachments: [], onAddFiles: added => { files.push(...added); }, onChange: value => changes.push(value), onSend: () => sent++, onRemoveAttachment: id => removed.push(id), ...extra });
  const node = selector => view.root.querySelector(selector);
  return { ...view, files, changes, removed, sent: () => sent, form: () => node('form'), field: () => node('textarea'), input: () => node('input[type="file"]') };
}
const parts = root => [...root.querySelector('.message-body').children].map(node =>
  node.matches('.attachment-list') ? 'AttachmentList' : node.matches('.turn-process-group') ? 'ProcessGroup' : node.matches('.message-markdown') ? 'Markdown' : node.matches('p.message-text') ? 'PlainText' : null).filter(Boolean);

test('picker is multiple and resets so the same file can be selected again', async t => {
  const c = await composer(t), input = c.input();
  let opened = 0; input.addEventListener('click', () => opened++);
  await click(c.button('添加图片或文件')); assert.equal(opened, 1); assert.equal(input.multiple, true);
  assert.equal(await pick(input, [picture, documentFile]), ''); assert.deepEqual(c.files, [picture, documentFile]);
  await pick(input, [picture]); assert.equal(c.files.length, 3);
});

test('drop and image paste add attachments; mixed text stays at selection and ordinary paste remains native', async t => {
  const c = await composer(t, { value: 'before after' }), transfer = { files: [documentFile], types: ['Files'], dropEffect: 'none' };
  await dispatch(c.form(), dragEvent('dragenter', transfer)); await dispatch(c.form(), dragEvent('dragover', transfer));
  assert.equal(transfer.dropEffect, 'copy'); assert.match(c.form().className, /drag-active/);
  await dispatch(c.form(), dragEvent('drop', transfer)); assert.deepEqual(c.files, [documentFile]); assert.doesNotMatch(c.form().className, /drag-active/);
  c.field().setSelectionRange(7, 7);
  const mixed = await dispatch(c.field(), paste([picture], 'pasted '));
  assert.equal(mixed.defaultPrevented, true); assert.deepEqual(c.files, [documentFile, picture]); assert.equal(c.changes[0], 'before pasted after');
  const plain = await dispatch(c.field(), paste([], 'ordinary')); assert.equal(plain.defaultPrevented, false);
});

test('chat command paste/drop explains refusal and preserves text and existing attachments', async t => {
  const c = await composer(t, { value: '/usage', onSendCommand() {}, attachments: [{ id: 'keep', file: picture }] });
  const mixed = await dispatch(c.field(), paste([documentFile], 'not command arguments'));
  assert.equal(mixed.defaultPrevented, true); assert.equal(c.files.length, 0); assert.deepEqual(c.changes, []);
  assert.match(c.text(), /命令不带附件/);
  await dispatch(c.form(), drop([picture]));
  assert.equal(c.files.length, 0); assert.match(c.text(), /命令不带附件/);
  assert.equal(all(c.root, '.attachment-list .attachment-card').length, 1);
  await click(c.button('移除 photo.png')); assert.deepEqual(c.removed, ['keep']);
});

test('terminal locked inputs reject paste/drop, including an in-flight shell command', async t => {
  const added = []; let resolve;
  const board = await draw(t, TerminalBoard, { value: 'hello', messages: [], onChange() {}, onSend() {}, onAddFiles: files => added.push(...files), shellSupported: true, onSendShell: () => new Promise(done => { resolve = done; }) });
  const form = () => board.root.querySelector('form.board-composer');
  const incoming = async () => {
    await dispatch(board.root.querySelector('textarea[aria-label="Terminal message"]'), paste([picture]));
    await dispatch(form(), drop([documentFile]));
  };
  for (const props of [{ pending: true }, { pending: false, disabled: true }]) { await board.update(props); await incoming(); assert.equal(added.length, 0); }
  await board.update({ disabled: false, value: '!pwd' });
  await submit(form());
  await board.update({ value: 'ordinary draft while shell pending' }); await incoming(); assert.equal(added.length, 0);
  await settled(() => resolve({ ok: true }));
  await incoming(); assert.equal(added.length, 2);
});

test('attachment-only submit works while busy; pending, offline and IME prevent resending', async t => {
  const c = await composer(t, { attachments: [{ id: 'one', file: picture }] });
  assert.equal(c.button('Send message').disabled, false); await click(c.button('Send message')); assert.equal(c.sent(), 1);
  await dispatch(c.field(), new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })); assert.equal(c.sent(), 1);
  for (const props of [{ pending: true }, { pending: false, disabled: true }]) {
    await c.update(props);
    assert.equal(c.button('Send message').disabled, true); assert.equal(c.field().disabled, true);
    await submit(c.form()); assert.equal(c.sent(), 1);
  }
  await c.update({ disabled: false, running: true });
  assert.equal(c.button('Send message').disabled, false);
  await click(c.button('Send message')); assert.equal(c.sent(), 2);
});

test('group disables picker/drop/paste and explains why', async t => {
  const c = await composer(t, { attachmentsAllowed: false }); assert.equal(c.button('群里暂不支持附件').disabled, true);
  await dispatch(c.form(), drop([picture], [])); await dispatch(c.field(), paste([picture]));
  assert.equal(c.files.length, 0); assert.match(c.text(), /群里暂不支持附件/); assert.equal(c.button('Send message').disabled, true);
});

test('pending and history distinguish image/file cards; removal sends the individual id', async t => {
  const removed = [];
  const list = await draw(t, AttachmentList, { attachments: [{ id: 'one', file: picture }, { id: 'two', file: documentFile }], onRemove: id => removed.push(id) });
  assert.ok(list.button('查看图片 photo.png')); assert.match(list.text(), /notes\.txt/); assert.match(list.text(), /5 B/); assert.ok(list.button('移除 photo.png'));
  await click(list.button('移除 notes.txt')); assert.deepEqual(removed, ['two']);
});

test('history file cards open their exact attachment path while draft and unsupported cards remain non-opening', async t => {
  const opened = [], attachment = { name: 'report.md', type: 'text/markdown', size: 7, path: '/workspace/uploads/20261022-1-report.md' };
  const unsupported = (await draw(t, Attachment, { attachment })).root.firstElementChild;
  assert.equal(unsupported.tagName, 'DIV'); assert.equal(unsupported.className, 'attachment-card file-card'); assert.equal(unsupported.querySelector('button')?.outerHTML, undefined);
  const history = await draw(t, Attachment, { deviceId: 'mac', attachment, attachmentLocation: 'upload:mouse-one', onOpenFile: target => opened.push(target) });
  await click(history.button('打开 report.md'));
  assert.equal(JSON.stringify(opened), JSON.stringify([{ deviceId: 'mac', location: 'upload:mouse-one', path: '/workspace/uploads/20261022-1-report.md', name: 'report.md' }]));
  const draft = await draw(t, Attachment, { deviceId: 'mac', attachment: { id: 'draft', file: documentFile, path: '/uploads/draft-notes.txt' }, attachmentLocation: 'upload:mouse-one', onOpenFile: target => opened.push(target), onRemove() {} });
  const draftCard = draft.root.querySelector('.attachment-card');
  assert.equal(draft.button('打开 notes.txt')?.outerHTML, undefined); assert.equal(draftCard.tagName, 'DIV'); assert.equal(draftCard.className, 'attachment-card file-card');
  assert.doesNotMatch(draft.root.innerHTML, /打开 notes\.txt/);
  assert.equal(opened.length, 1);
});

const viewerFor = url => document.querySelector(`dialog img[src="${url}"]`);

test('image attachments still use the image viewer instead of the file side panel', async t => {
  t.mock.method(URL, 'createObjectURL', () => 'blob:picture'); t.mock.method(URL, 'revokeObjectURL', () => {});
  const opened = [], card = await draw(t, Attachment, { deviceId: 'mac', attachment: { file: picture, path: '/workspace/uploads/photo.png' }, attachmentLocation: 'upload:mouse-one', onOpenFile: target => opened.push(target) });
  await click(card.button('查看图片 photo.png'));
  assert.equal(opened.length, 0); assert.ok(viewerFor('blob:picture'));
});

test('blob URLs open the image dialog and are revoked; unmounted async reads cannot leak URLs', async t => {
  const created = [], revoked = [];
  t.mock.method(URL, 'createObjectURL', blob => { created.push(blob); return 'blob:preview'; }); t.mock.method(URL, 'revokeObjectURL', url => revoked.push(url));
  const card = await draw(t, Attachment, { attachment: { file: picture } });
  assert.equal(card.button('查看图片 photo.png').disabled, false); await click(card.button('查看图片 photo.png')); assert.ok(viewerFor('blob:preview'));
  assert.equal(viewerFor('blob:preview').alt, 'photo.png');
  await card.unmount(); assert.deepEqual(revoked, ['blob:preview']);
  let resolve; const late = await draw(t, Attachment, { attachment: { name: 'remote.png', type: 'image/png', path: '/uploads/remote.png' }, loadAttachment: () => new Promise(done => { resolve = done; }) });
  assert.equal(typeof resolve, 'function');
  await late.unmount(); await settled(() => resolve(picture)); assert.equal(created.length, 1);
});

test('switching attachments never creates a URL for a late image from the old window', async t => {
  let resolveOld;
  const old = new Promise(resolve => { resolveOld = resolve; });
  const current = new Blob(['new image'], { type: 'image/png' }), created = [], revoked = [];
  t.mock.method(URL, 'createObjectURL', blob => { created.push(blob); return 'blob:current'; }); t.mock.method(URL, 'revokeObjectURL', url => revoked.push(url));
  const loadAttachment = windowId => windowId === 'old' ? old : Promise.resolve(current);
  const attachment = { name: 'same.png', type: 'image/png', path: '/uploads/same.png' };
  const card = await draw(t, Attachment, { windowId: 'old', attachment, loadAttachment });
  await card.update({ windowId: 'new' });
  const image = () => card.root.querySelector('img')?.getAttribute('src');
  assert.equal(image(), 'blob:current');
  await settled(() => resolveOld(new Blob(['old image'], { type: 'image/png' })));
  assert.deepEqual(created, [current]);
  assert.equal(image(), 'blob:current');
  assert.deepEqual(revoked, []);
});

test('failed history image keeps its name and offers retry', async t => {
  let attempts = 0;
  const card = await draw(t, Attachment, { attachment: { name: 'remote.png', type: 'image/png', size: 120 }, loadAttachment: async () => { attempts++; throw new Error('Offline'); } });
  assert.match(card.text(), /remote.png/); assert.match(card.text(), /图片未载入/);
  await click(all(card.root, 'button').find(node => node.textContent.includes('重试'))); await settled(); assert.equal(attempts, 2);
});

test('of thirty sized history images, only cards entering view are read, once each', async t => {
  const observers = [], reads = [];
  class Observer {
    constructor(notify) { this.notify = notify; this.connected = true; observers.push(this); }
    observe(target) { this.target = target; }
    disconnect() { this.connected = false; }
    enter(isIntersecting = true) { return settled(() => this.notify([{ isIntersecting }])); }
  }
  replaceGlobal(t, 'IntersectionObserver', Observer);
  t.mock.method(URL, 'createObjectURL', () => 'blob:seen'); t.mock.method(URL, 'revokeObjectURL', () => {});
  const loadAttachment = (_id, attachment) => { reads.push(attachment.path); return Promise.resolve(picture); };
  const show = attachment => draw(t, Attachment, { windowId: 'one', attachment, loadAttachment });
  const image = id => ({ name: `${id}.png`, type: 'image/png', path: `/uploads/${id}.png` });
  const sized = id => ({ ...image(id), width: 640, height: 480 });
  const source = card => card.root.querySelector('img')?.getAttribute('src');
  const cards = [];
  for (let index = 0; index < 30; index++) cards.push(await show(sized(index)));
  assert.ok(observers.every((value, index) => value.target === cards[index].root.querySelector('.attachment-card--sized')));
  await observers[3].enter(false);
  assert.deepEqual(reads, []);
  for (const value of observers.slice(0, 3)) await value.enter();
  await observers[0].enter();
  assert.deepEqual(reads, [0, 1, 2].map(index => image(index).path));
  assert.equal(source(cards[0]), 'blob:seen');
  assert.ok(observers.slice(0, 3).every(value => !value.connected));
  await cards[5].unmount(); await observers[5].enter();
  assert.equal(reads.length, 3);
  assert.equal(observers[5].connected, false);
  const draft = await show({ ...sized('draft'), file: picture });
  const legacy = await show(image('legacy'));
  globalThis.IntersectionObserver = undefined;
  const fallback = await show(sized('no-observer'));
  for (const card of [draft, legacy, fallback]) assert.equal(source(card), 'blob:seen');
  assert.equal(observers.length, 30);
  assert.deepEqual(reads.slice(3), [image('legacy').path, image('no-observer').path]);
});

test('assistant image-only replies reuse the user attachment component without an empty text block', async t => {
  const attachment = { name: 'acceptance.png', type: 'image/png', size: 123, path: '/fixture/acceptance.png' };
  const shown = [], loads = [];
  t.mock.method(URL, 'createObjectURL', blob => { shown.push(blob); return 'blob:acceptance'; }); t.mock.method(URL, 'revokeObjectURL', () => {});
  const loadAttachment = async (...args) => { loads.push(args); return picture; };
  for (const role of ['assistant', 'user']) {
    for (const text of ['', ' \n ']) {
      const message = { role, name: 'Fixture', text, date: '2026-10-03T00:00:00Z', attachments: [attachment], phase: 'done' };
      loads.length = 0; shown.length = 0;
      const view = await draw(t, ChatMessage, { message, loadAttachment, windowId: 'fixture' });
      assert.ok(view.button('查看图片 acceptance.png'));
      assert.equal(view.root.querySelector('.message-text, .message-markdown')?.outerHTML, undefined);
      assert.deepEqual(loads.map(([windowId, value]) => [windowId, value === attachment]), [['fixture', true]]);
      assert.deepEqual(shown, [picture]);
      await view.unmount();
    }
  }
});

test('assistant message in 1v1 renders tools, then text, then attachments', async t => {
  const view = await draw(t, ChatMessage, {
    message: {
      id: 'm1', role: 'assistant', name: 'kimi', date: Date.now(), text: '正文在这里',
      attachments: [{ id: 'att1', file: picture }],
      traces: [{ id: 't1', label: 'bash', status: 'done', input: 'ls', output: 'ok' }],
    },
  });
  assert.deepEqual(parts(view.root), ['ProcessGroup', 'Markdown', 'AttachmentList']);
  await click(view.root.querySelector('.turn-process-summary'));
  assert.equal(all(view.root, '.turn-process-item').length, 1);
  assert.match(view.root.querySelector('.turn-process-item').textContent, /ok/);
});

test('user message and group message keep attachments above text', async t => {
  const base = { id: 'm2', name: 'sample-user', date: Date.now(), text: '她的字', attachments: [{ id: 'att2', file: picture }] };
  const user = await draw(t, ChatMessage, { message: { ...base, role: 'user' } });
  assert.deepEqual(parts(user.root), ['AttachmentList', 'Markdown']);
  const group = await draw(t, GroupConversation, { messages: [{ ...base, role: 'assistant', text: '合同在 `/tmp/a.md`' }] });
  assert.deepEqual(parts(group.root), ['AttachmentList', 'PlainText']);
  assert.match(group.text(), /合同在 `\/tmp\/a\.md`/); assert.equal(group.root.querySelector('.message-path-link')?.outerHTML, undefined);
});

test('group plain text links only recognized complete backtick paths', async t => {
  const opened = [];
  const fileContext = { deviceId: 'A', workspaceId: 'w', workspaceRoot: '/tmp', workDir: '/tmp/sub' };
  const group = await draw(t, GroupConversation, { deviceId: 'A', messages: [{ id: 'm', role: 'assistant', text: '`/tmp/a.md` `docs/b.md`', date: '2026-01-01T00:00:00Z', attachments: [{ name: 'brief.md', type: 'text/markdown', size: 5, path: '/uploads/brief.md' }] }], fileContext, attachmentLocation: 'upload:group', onOpenFile: target => opened.push(target) });
  for (const link of all(group.root, '.message-path-link')) await click(link);
  await click(group.button('打开 brief.md'));
  assert.equal(JSON.stringify(opened), JSON.stringify([{ deviceId: 'A', location: 'workspace:w', path: 'a.md' }, { deviceId: 'A', location: 'workspace:w', path: 'sub/docs/b.md' }, { deviceId: 'A', location: 'upload:group', path: '/uploads/brief.md', name: 'brief.md' }]));
  opened.length = 0;
  const quoted = await draw(t, QuotedPathText, { text: '合同 `/tmp/a.md`，相对 `docs/a.md`，散文 /tmp/b.md', fileContext: { deviceId: 'A' }, onOpenFile: target => opened.push(target) });
  const links = all(quoted.root, '.message-path-link');
  assert.equal(links.length, 1); assert.equal(links[0].textContent, '`/tmp/a.md`');
  await click(links[0]); assert.equal(JSON.stringify(opened), JSON.stringify([{ deviceId: 'A', location: 'disk', path: 'tmp/a.md' }]));
  const unclosed = await draw(t, QuotedPathText, { text: '没收口 `/tmp/a.md', fileContext: { deviceId: 'A' }, onOpenFile() {} });
  assert.equal(unclosed.root.innerHTML, '没收口 `/tmp/a.md');
});
