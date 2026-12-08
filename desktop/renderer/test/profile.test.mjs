import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import { act, all, button, click, compile, dispatch, evaluate, failOnConsoleErrors, listenerLedger, load, mount, replaceGlobal, settled, submit, text, type } from './dom-harness.mjs';
import { profileError } from '../src/profileActions.js';

failOnConsoleErrors();

const rejectSave = async () => { throw new Error('server refused change'); };
const busyArchive = () => Object.assign(new Error('agent is busy'), { status: 409 });
const css = () => readFileSync(new URL('../src/profile.css', import.meta.url), 'utf8');
const hoverTip = async node => {
  await dispatch(node, new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
  return text(document.querySelector('.ui-tooltip'));
};

// deviceSource freezes the bridge's methods when its module is evaluated, so the bridge is in place before any load().
let converter = async () => { throw new Error('no conversion expected'); };
const host = window, priorBridge = Object.getOwnPropertyDescriptor(host, 'mousecrew');
host.mousecrew = { convertAvatarImage: (...args) => converter(...args) };
after(() => { if (priorBridge) Object.defineProperty(host, 'mousecrew', priorBridge); else delete host.mousecrew; });
let withoutConverter;
function editorWithoutConverter() {
  if (!withoutConverter) {
    const bridge = host.mousecrew;
    host.mousecrew = undefined;
    try { withoutConverter = evaluate(compile('AvatarEditor.jsx')).default; } finally { host.mousecrew = bridge; }
  }
  return withoutConverter;
}

function canvases(t) {
  const previews = [], exports = [], sizes = [], encodes = [];
  const png = new Blob(['synthetic image encoder output'], { type: 'image/png' });
  const preview = { clearRect() {}, drawImage: image => previews.push(image) };
  const exported = { scale() {}, beginPath() {}, clip() {}, arc: (...args) => exports.push(['arc', ...args]), drawImage: (...args) => exports.push(['image', ...args]) };
  t.mock.method(HTMLCanvasElement.prototype, 'getContext', function () {
    if (this.isConnected) return preview;
    sizes.push([this.width, this.height]);
    return exported;
  });
  t.mock.method(HTMLCanvasElement.prototype, 'toBlob', function (callback, mime) { encodes.push(mime); callback(png); });
  return { previews, exports, sizes, encodes, png, current: () => previews.at(-1) };
}

async function pick(dialog, file) {
  const picker = dialog.querySelector('input[type="file"]');
  Object.defineProperty(picker, 'files', { configurable: true, value: [file] });
  await dispatch(picker, new Event('change', { bubbles: true }));
  await settled();
}

function imageFile(type, { name = 'sample', size } = {}) {
  const file = new File([new Uint8Array([1, 2])], name, { type });
  if (size !== undefined) Object.defineProperty(file, 'size', { configurable: true, value: size });
  return file;
}

async function avatarEditor(t, { convert, decode = async () => ({ width: 160, height: 120, close() {} }), Editor = load('AvatarEditor.jsx') } = {}) {
  const painted = canvases(t), conversions = [], decodes = [];
  converter = async (...args) => { conversions.push(args); if (!convert) throw new Error('no conversion expected'); return convert(...args); };
  replaceGlobal(t, 'createImageBitmap', async (...args) => { decodes.push(args); return decode(...args); });
  const view = await mount(React.createElement(Editor, { name: 'Example', onSave() {}, onClose() {} }));
  t.after(view.unmount);
  const dialog = view.container.querySelector('dialog.avatar-dialog');
  return {
    ...painted, conversions, decodes, dialog,
    save: () => button(dialog, '保存头像'),
    accept: () => dialog.querySelector('input[type="file"]').getAttribute('accept').split(','),
    async choose(type, options) { const file = imageFile(type, options); await pick(dialog, file); return file; },
  };
}

async function nameEditor(t, onSave) {
  const view = await mount(React.createElement(load('EditableIdentity.jsx', 'EditableName'), { name: 'Example', displayName: 'Example', onSave }));
  t.after(view.unmount);
  const root = view.container;
  return {
    root,
    begin: () => click(button(root, '修改Example的名字')),
    input: () => root.querySelector('input[aria-label="新的名字"]'),
    form: () => root.querySelector('form'),
    label: () => text(root.querySelector('.window-name')),
  };
}

const rowElement = props => React.createElement(load('WindowRow.jsx'), { displayName: props.name, ...props });
async function mountRow(t, props) {
  const view = await mount(rowElement(props));
  t.after(view.unmount);
  return Object.assign(view, { row: () => view.container.querySelector('.window-row') });
}

async function openMenu(target) {
  const menu = target.querySelector('[role="menu"]');
  assert.equal(menu.matches(':popover-open'), false, 'the menu starts closed');
  await dispatch(target, new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30, button: 2 }));
  assert.equal(menu.matches(':popover-open'), true, 'right-click opens the menu');
  return menu;
}

test('avatars and names expose pencil with hover/focus styles, never always-visible pencil', async t => {
  const avatar = await mount(React.createElement(load('EditableIdentity.jsx', 'EditableAvatar'), { src: 'avatar.png', name: 'Example' }));
  t.after(avatar.unmount);
  assert.ok(avatar.container.querySelector('button.editable-avatar > .avatar-pencil'), 'the avatar carries its pencil');
  const name = await nameEditor(t, async () => {});
  assert.ok(name.root.querySelector('button.name-pencil'), 'the name carries its pencil');
  const styles = css();
  for (const pencil of ['avatar-pencil', 'name-pencil']) assert.match(styles, new RegExp(`\\.${pencil}\\{[^}]*opacity:0`));
  assert.match(styles, /\.editable-avatar:hover \.avatar-pencil/);
  assert.match(styles, /\.editable-name:hover \.name-pencil/);
});

test('inline name Escape cancels without saving; rejected Enter leaves original label unchanged', async t => {
  let calls = 0, accept = false;
  const name = await nameEditor(t, async () => { calls++; if (!accept) await rejectSave(); });
  await name.begin();
  await type(name.input(), 'Changed');
  await dispatch(name.input(), new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(calls, 0); assert.equal(name.input(), null, 'Escape closes the editor');
  assert.equal(name.label(), 'Example'); assert.doesNotMatch(name.root.innerHTML, /Changed/);
  await name.begin(); await type(name.input(), 'Changed');
  const form = name.form();
  await act(async () => { form.requestSubmit(); form.requestSubmit(); }); await settled();
  assert.equal(calls, 1); assert.match(text(name.root), /server refused change/);
  assert.equal(name.input().value, 'Changed');
  await click(button(name.root, '取消'));
  assert.equal(name.input(), null); assert.equal(name.label(), 'Example'); assert.doesNotMatch(name.root.innerHTML, /Changed/);
  await name.begin(); await type(name.input(), 'Changed');
  accept = true; await submit(name.form()); await settled();
  assert.equal(calls, 2); assert.equal(name.input(), null);
  assert.equal(name.label(), 'Example'); assert.doesNotMatch(name.root.innerHTML, /Changed/);
});

test('IME Enter is not submitted; rename failure never closes the editor and displays the server reason', async t => {
  let calls = 0;
  const name = await nameEditor(t, async () => { calls++; throw new Error('displayName conflict'); });
  await name.begin();
  const composing = new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true });
  assert.equal(composing.isComposing, true, 'the event really is mid-composition');
  await dispatch(name.input(), composing);
  assert.equal(composing.defaultPrevented, true, 'the composing Enter is held back'); assert.equal(calls, 0);
  await type(name.input(), 'Changed');
  await submit(name.form()); await settled();
  assert.equal(calls, 1);
  assert.match(text(name.root), /displayName conflict/);
  assert.ok(name.input(), 'the editor stays open');
});

test('window menu has exactly rename/archive; archive only opens confirmation; model is absent and status is last', async t => {
  let calls = 0;
  const view = await mountRow(t, { name: 'Example', avatar: 'avatar.png', model: 'Model A', status: 'idle', onSelect() {}, onArchive() { calls++; } });
  const row = view.row();
  assert.equal(text(row.querySelector('.window-name')), 'Example');
  assert.doesNotMatch(row.outerHTML, /window-model|Model A/);
  assert.equal(row.lastElementChild.className, 'window-status');
  const select = row.querySelector('.window-select');
  assert.equal(select.className, 'window-select'); assert.equal(select.getAttribute('aria-description'), 'Idle');
  assert.match(row.querySelector('.window-status').innerHTML, /^<i class="status-dot idle"[^>]*><\/i>$/);
  const menu = await openMenu(row);
  assert.deepEqual(all(menu, '[role="menuitem"]').map(item => text(item).trim()), ['重命名', '归档']);
  await click(button(menu, '归档'));
  assert.equal(calls, 0);
  const dialog = view.container.querySelector('dialog.ui-confirm-dialog');
  assert.equal(dialog?.matches(':modal'), true, 'archive opens a confirmation');
  assert.match(text(dialog), /这个窗口的所有会话和聊天记录会收进工作区的归档文件夹，窗口从列表移走/);
});

for (const file of ['WindowRow.jsx', 'GroupMemberMenu.jsx']) test(`${file} removes rename on success and can reopen without a stale lock`, async t => {
  const Menu = load(file), writes = [];
  let succeed;
  function Owner() {
    const [name, setName] = React.useState('Original');
    const onRename = next => { writes.push(next); return new Promise(resolve => { succeed = () => { setName(next); resolve(); }; }); };
    return React.createElement(Menu, { name, displayName: name, status: 'idle', onSelect() {}, onRename }, React.createElement('span', null, name));
  }
  const view = await mount(React.createElement(Owner));
  t.after(view.unmount);
  const target = view.container.querySelector('.window-row, .group-member-label');
  const rename = () => view.container.querySelector('dialog.rename-dialog');
  for (const name of ['First', 'Second']) {
    await click(button(await openMenu(target), '重命名'));
    const input = rename().querySelector('input');
    assert.equal(input.value, writes.at(-1) ?? 'Original');
    await type(input, name);
    await submit(rename().querySelector('form')); await settled();
    assert.equal(writes.at(-1), name, 'submitting sends the rename');
    assert.ok(rename(), 'the rename dialog stays open until the rename succeeds');
    await settled(() => succeed());
    assert.equal(rename(), null);
  }
  assert.deepEqual(writes, ['First', 'Second']);
});

const withoutMountIds = html => html.replace(/ id="_r_[^"]*_"/g, '');
test('window rows always show the hold reason and reset, but add no label for null', async t => {
  const props = { name: 'Side', status: 'stopped', sideThread: '主线', onSelect() {} };
  const plain = await mountRow(t, props);
  const releaseAt = new Date(2026, 10, 12, 4, 51).toISOString();
  for (const [humanReviewHold, label] of [[null, ''], [{ reason: 'quota', releaseAt }, '额度用完 · 11/12 04:51重置'], [{ reason: 'cybersecurity' }, '被判停着 · 等你处理']]) {
    const view = await mountRow(t, { ...props, humanReviewHold });
    const labels = all(view.container, '.human-review-hold-label');
    assert.equal(labels.length, label ? 1 : 0);
    if (label) {
      assert.equal(text(labels[0]), label);
      const select = view.container.querySelector('.window-select');
      assert.equal(select.className, 'window-select has-side-thread');
      assert.equal(select.getAttribute('aria-description'), `Ready to start · ${label}`);
    } else assert.equal(withoutMountIds(view.container.innerHTML), withoutMountIds(plain.container.innerHTML));
  }
  const login = await mountRow(t, { ...props, status: 'login-required', humanReviewHold: { reason: 'cybersecurity' } });
  assert.equal(login.container.querySelector('.window-select.has-side-thread').getAttribute('aria-description'), 'Error · 要重新登录');
});

test('side-window rows show held thread as text and collected state without interpreting hostile markup', async t => {
  const thread = '<img src=x onerror=alert(1)>';
  const view = await mountRow(t, { name: 'Side', status: 'idle', sideThread: thread, collected: true, onSelect() {} });
  const row = view.row(), side = row.querySelector('.window-side-thread');
  assert.equal(text(side), `「${thread}」`);
  assert.equal(side.children.length, 0, 'the thread name stays text');
  assert.equal(all(row, 'img').length, 1, 'only the avatar is an image');
  assert.equal(row.getAttribute('data-collected'), 'true');
  assert.match(side.innerHTML, /「&lt;img src=x onerror=alert\(1\)&gt;」/);
  assert.doesNotMatch(row.outerHTML, /拿着|收了|window-model/);
  for (const collected of [false, true]) {
    const other = (await mountRow(t, { name: 'Side', status: 'idle', sideThread: '主线', model: 'hidden', collected, onSelect() {} })).row();
    assert.equal(other.lastElementChild.className, 'window-status');
    assert.equal(await hoverTip(other.querySelector('.status-dot')), 'Idle');
    const select = other.querySelector('.window-select');
    assert.equal(select.className, 'window-select has-side-thread');
    assert.equal(select.getAttribute('aria-description'), 'Idle');
    assert.doesNotMatch(other.outerHTML, /拿着|收了|window-model/);
  }
});

for (const [kind, failure, copy] of [
  ['409', busyArchive, /现在忙，等它空下来再归档/],
  ['session_save_failed', () => Object.assign(new Error('session save failed'), { status: 500, code: 'session_save_failed' }), /会话记录没有保存成功，窗口没有归档/],
]) test(`archive cancellation never writes; the row confirms once, keeps the ${kind} error, and closes on retry success`, async t => {
  let calls = 0, fail = true, release;
  const props = { name: 'Example', status: 'idle', onSelect() {}, onArchive: () => {
    calls++;
    return new Promise((resolve, reject) => { release = fail ? () => reject(failure()) : resolve; });
  } };
  const view = await mountRow(t, props);
  const dialog = () => view.container.querySelector('dialog.ui-confirm-dialog');
  const open = async () => {
    await click(button(await openMenu(view.row()), '归档'));
    assert.equal(dialog()?.matches(':modal'), true, 'archive opens its confirmation');
  };
  await open(); await click(button(dialog(), '取消'));
  assert.equal(calls, 0); assert.equal(dialog(), null);
  await open(); await dispatch(dialog(), new Event('cancel', { cancelable: true }));
  assert.equal(calls, 0); assert.equal(dialog(), null);
  await open();
  const confirm = button(dialog(), '确认归档'), cancel = button(dialog(), '取消');
  await act(async () => { confirm.click(); confirm.click(); cancel.click(); });
  assert.equal(calls, 1); assert.ok(dialog(), 'cancelling while the archive is in flight keeps the dialog');
  await dispatch(dialog(), new Event('cancel', { cancelable: true }));
  assert.ok(dialog(), 'Escape while the archive is in flight keeps the dialog');
  await settled(() => release());
  assert.equal(calls, 1);
  assert.match(text(dialog()), copy);
  for (const status of ['stuck', 'needs_input', 'busy']) {
    await view.rerender(rowElement({ ...props, status }));
    assert.equal(button(dialog(), '确认归档').disabled, true, status);
  }
  await click(button(dialog(), '确认归档')); await settled();
  assert.equal(calls, 1);
  fail = false;
  await view.rerender(rowElement({ ...props, status: 'idle' }));
  await click(button(dialog(), '确认归档')); await settled();
  assert.equal(calls, 2); assert.ok(dialog(), 'the dialog stays open until the retried archive succeeds');
  await settled(() => release());
  assert.equal(dialog(), null);
});

test('crop passes 512 square PNG blob to callback; rejected save stays open; Escape itself never saves', async t => {
  const painted = canvases(t), saves = [], image = { width: 800, height: 400, close() {} };
  let closed = 0;
  replaceGlobal(t, 'createImageBitmap', async () => image);
  const view = await mount(React.createElement(load('AvatarEditor.jsx'), { name: 'Example', onClose() { closed++; }, onSave: async blob => { saves.push(blob); await rejectSave(); } }));
  t.after(view.unmount);
  const dialog = view.container.querySelector('dialog.avatar-dialog');
  await pick(dialog, imageFile('image/png'));
  assert.equal(button(dialog, '保存头像').disabled, false, 'a picked image could be saved');
  await dispatch(dialog, new Event('cancel', { cancelable: true }));
  assert.equal(saves.length, 0, 'Escape does not save'); assert.equal(closed, 1);
  await click(button(dialog, '保存头像')); await settled();
  assert.equal(saves.length, 1); assert.equal(saves[0], painted.png); assert.equal(closed, 1, 'a rejected save keeps the editor');
  assert.deepEqual(painted.sizes, [[512, 512]]);
  assert.deepEqual(painted.exports[0], ['arc', 160, 160, 160, 0, Math.PI * 2]);
  assert.deepEqual(painted.exports[1], ['image', image, -160, 0, 640, 320]);
  assert.deepEqual(painted.encodes, ['image/png']);
  assert.match(text(dialog), /server refused change/);
});

for (const [type, extension, converted] of [
  ['image/png', 'png', false], ['image/jpeg', 'jpg', false], ['image/webp', 'webp', false],
  ['image/avif', 'avif', false], ['image/gif', 'gif', false], ['image/bmp', 'bmp', false],
  ['image/heic', 'heic', true], ['image/heif', 'heif', true], ['image/tiff', 'tiff', true],
]) test(`avatar ${type} reaches the cropper through the right decoder`, async t => {
  const image = { width: 160, height: 120, close() {} };
  const editor = await avatarEditor(t, { convert: async () => ({ ok: true, value: new Uint8Array([3]) }), decode: async () => image });
  const file = await editor.choose(type);
  assert.equal(editor.save().disabled, false);
  assert.equal(editor.current(), image);
  assert.equal(editor.conversions.length, converted ? 1 : 0);
  assert.equal(editor.decodes.length, 1);
  assert.equal(editor.decodes[0][1].imageOrientation, 'from-image');
  if (converted) {
    assert.deepEqual([...editor.conversions[0][0]], [1, 2]); assert.equal(editor.conversions[0][1], 2048);
    assert.equal(editor.decodes[0][0].type, 'image/png'); assert.deepEqual([...new Uint8Array(await editor.decodes[0][0].arrayBuffer())], [3]);
  } else assert.equal(editor.decodes[0][0], file);
  const accept = editor.accept();
  assert.ok(accept.includes(type)); assert.ok(accept.includes(`.${extension}`));
  if (type === 'image/tiff') assert.ok(accept.includes('.tif'));
});

test('avatar allows 50 MB, rejects one extra byte and lists every allowed format for unsupported input', async t => {
  const editor = await avatarEditor(t);
  await editor.choose('image/jpeg', { size: 50 * 1024 * 1024 });
  assert.equal(editor.decodes.length, 1, '50 MB is decoded');
  await editor.choose('image/jpeg', { size: 50 * 1024 * 1024 + 1 });
  assert.equal(editor.decodes.length, 1, 'one byte more is not decoded');
  assert.match(text(editor.dialog), /图片太大了，请选择 50 MB 以内的图片/);
  await editor.choose('image/svg+xml');
  assert.equal(editor.decodes.length, 1, 'unsupported input is not decoded');
  assert.match(text(editor.dialog), /请选择 PNG、JPG、WebP、AVIF、GIF、BMP、HEIC、HEIF 或 TIFF/);
});

test('avatar empty MIME uses case-insensitive file extension and rejects unsupported sequences', async t => {
  const editor = await avatarEditor(t, { convert: async () => ({ ok: true, value: new Uint8Array([3]) }) });
  await editor.choose('', { name: 'Mouse.HEIC' });
  assert.equal(editor.conversions.length, 1, 'an upper-case .HEIC without MIME is converted');
  await editor.choose('image/heic-sequence', { name: 'Mouse.HEICS' });
  assert.equal(editor.conversions.length, 1, 'a HEIC sequence is not converted');
  assert.match(text(editor.dialog), /请选择 PNG/);
});

for (const [width, height, expected] of [[2048, 1024, null], [2049, 1000, [2048, 1000]], [1000, 2049, [1000, 2048]], [8064, 6048, [2048, 1536]]]) {
  test(`avatar ${width}x${height} is proportionally prepared without a pixel ceiling`, async t => {
    let closed = 0;
    const original = { width, height, close() { closed++; } };
    const resized = { width: expected?.[0], height: expected?.[1], close() {} };
    const editor = await avatarEditor(t, { decode: async (_source, options) => options.resizeWidth ? resized : original });
    await editor.choose('image/jpeg');
    assert.equal(editor.current(), expected ? resized : original);
    assert.equal(editor.decodes.length, expected ? 2 : 1);
    assert.equal(closed, expected ? 1 : 0);
    if (expected) {
      assert.equal(editor.decodes[1][0], original);
      assert.equal(editor.decodes[1][1].resizeWidth, expected[0]);
      assert.equal(editor.decodes[1][1].resizeHeight, expected[1]);
      assert.equal(editor.decodes[1][1].resizeQuality, 'high');
    }
  });
}

for (const [type, label] of [['image/heic', 'HEIC'], ['image/tiff', 'TIFF'], ['image/avif', 'AVIF']]) {
  test(`avatar ${label} decode errors never reveal native paths`, async t => {
    const editor = await avatarEditor(t, { convert: async () => ({ ok: false, error: { code: 'avatar_unreadable', message: '/private/secret failed' } }), decode: async () => { throw Error('/private/secret'); } });
    await editor.choose(type);
    assert.match(text(editor.dialog), new RegExp(`这张 ${label} 图片读不了，换一张试试。`));
    assert.doesNotMatch(editor.dialog.innerHTML, /private|secret/);
  });
}

for (const convert of [undefined, async () => ({ ok: false, error: { code: 'avatar_format_unsupported' } })]) {
  test(`avatar missing or non-Mac conversion capability is explained`, async t => {
    const editor = await avatarEditor(t, convert ? { convert } : { Editor: editorWithoutConverter() });
    if (!convert) {
      const accept = editor.accept();
      assert.equal(accept[0], 'image/jpeg');
      for (const excluded of ['image/heic', '.heic', 'image/heif', '.heif', 'image/tiff', '.tif', '.tiff']) {
        assert.equal(accept.includes(excluded), false, `accept omits ${excluded} without converter`);
      }
      for (const kept of ['image/png', 'image/webp', 'image/avif', 'image/gif', 'image/bmp']) {
        assert.ok(accept.includes(kept), `accept keeps ${kept}`);
      }
    }
    await editor.choose('image/heic');
    assert.match(text(editor.dialog), /这台电脑读不了 HEIC 图片，先转成 JPG 或 PNG 再试。/);
    assert.equal(editor.conversions.length, convert ? 1 : 0);
    assert.equal(editor.decodes.length, 0);
  });
}

test('late HEIC success cannot replace a newer PNG and its bitmap is released', async t => {
  let finish, closed = 0;
  const png = { width: 20, height: 20, close() {} }, heic = { width: 10, height: 10, close() { closed++; } };
  const editor = await avatarEditor(t, { convert: () => new Promise(resolve => { finish = resolve; }), decode: async source => source instanceof File ? png : heic });
  await editor.choose('image/heic');
  assert.equal(typeof finish, 'function', 'the HEIC conversion is in flight');
  await editor.choose('image/png');
  assert.equal(editor.current(), png);
  assert.equal(editor.save().disabled, false, 'the newer PNG is ready while the HEIC is still converting'); assert.doesNotMatch(text(editor.dialog), /正在读取/);
  await settled(() => finish({ ok: true, value: new Uint8Array([3]) }));
  assert.equal(editor.decodes.length, 2, 'the late HEIC was decoded');
  assert.equal(editor.current(), png); assert.equal(closed, 1);
  assert.doesNotMatch(text(editor.dialog), /正在读取/);
});

test('late HEIC failure cannot overwrite a newer PNG or its status', async t => {
  let finish;
  const editor = await avatarEditor(t, { convert: () => new Promise(resolve => { finish = resolve; }) });
  await editor.choose('image/heic');
  assert.equal(typeof finish, 'function', 'the HEIC conversion is in flight');
  await editor.choose('image/png');
  assert.equal(editor.save().disabled, false, 'the newer PNG can be saved before the HEIC fails'); assert.doesNotMatch(text(editor.dialog), /正在读取/);
  await settled(() => finish({ ok: false }));
  assert.equal(editor.save().disabled, false, 'the newer PNG can be saved');
  assert.doesNotMatch(text(editor.dialog), /读不了|正在读取/);
});

test('closing while HEIC converts discards and releases its late bitmap', async t => {
  let finish, closed = 0;
  canvases(t);
  converter = () => new Promise(resolve => { finish = resolve; });
  replaceGlobal(t, 'createImageBitmap', async () => ({ width: 20, height: 20, close() { closed++; } }));
  const view = await mount(React.createElement(load('EditableIdentity.jsx', 'EditableAvatar'), { name: 'Example', onSave() {} }));
  t.after(view.unmount);
  const editor = () => view.container.querySelector('dialog.avatar-dialog');
  await click(button(view.container, '更换Example的头像'));
  await pick(editor(), imageFile('image/heic'));
  assert.equal(typeof finish, 'function', 'the HEIC conversion is in flight');
  assert.match(text(editor()), /正在读取图片/);
  await click(button(editor(), '关闭头像编辑'));
  assert.equal(editor(), null, 'the close button takes the editor away');
  await settled(() => finish({ ok: true, value: new Uint8Array([3]) }));
  assert.equal(closed, 1);
  await click(button(view.container, '更换Example的头像'));
  assert.equal(button(editor(), '保存头像').disabled, true);
});

test('identity components contain no disconnected callbacks or copy', () => {
  const files = ['profileActions.js', 'EditableIdentity.jsx', 'AvatarEditor.jsx', 'RenameDialog.jsx', 'ArchiveDialog.jsx'];
  for (const file of files) {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, new RegExp(['还没', '接上'].join('') + '|Unavailable'));
  }
});

test('row background selects once while nested controls and pending rows keep their own behavior', async t => {
  let calls = 0;
  const props = { name: 'Example', status: 'idle', onSelect() { calls++; }, approvalCount: 1 };
  const view = await mountRow(t, props);
  await click(view.row()); assert.equal(calls, 1);
  for (const name of ['window-select', 'window-approval-button']) {
    const control = view.row().querySelector(`.${name}`);
    assert.equal(control.className, name); await click(control);
  }
  assert.equal(calls, 3);
  await view.rerender(rowElement({ ...props, pending: true }));
  await click(view.row()); assert.equal(calls, 3);
});

test('login expiry replaces approval, busy and awake labels in every sidebar row', async t => {
  const markup = (await mountRow(t, { name: '副窗鼠', status: 'login-required', sideThread: '主线', approvalCount: 2, onSelect() {} })).row().outerHTML;
  assert.match(markup, /status-dot failed/); assert.match(markup, /要重新登录/);
  assert.doesNotMatch(markup, /Needs approval|醒着/);
});

test('awake side rows keep the approval action and count beside their side state', async t => {
  const row = (await mountRow(t, { name: '副窗鼠', status: 'waiting_approval', sideThread: '主线', approvalCount: 2, onSelect() {} })).row();
  const approval = row.querySelector('.window-approval-button');
  assert.ok(approval);
  assert.equal(approval.getAttribute('aria-label'), '副窗鼠有2个工具请求等你确认');
  assert.equal(await hoverTip(approval), 'Needs approval · 2');
  assert.match(row.outerHTML, /status-dot waiting_approval/);
  assert.doesNotMatch(approval.outerHTML, /Needs approval<|醒着/);
});

test('context menu survives the opening pointerup/click, dismisses on a later outside press, and cleans listeners', async t => {
  const listeners = await listenerLedger(t);
  const view = await mountRow(t, { name: 'Example', avatar: 'avatar.png', status: 'idle', onSelect() {} });
  const row = view.row(), outside = document.body.appendChild(document.createElement('button'));
  t.after(() => outside.remove());
  const open = ['focusin:true', 'keydown:false', 'pointerdown:true', 'scroll:true'];
  const menu = await openMenu(view.row());
  assert.equal(menu.getAttribute('popover'), 'manual');
  assert.deepEqual(listeners(), open, 'the open menu listens on the document');
  for (const name of ['pointerup', 'click']) await dispatch(outside, new PointerEvent(name, { bubbles: true, cancelable: true }));
  assert.equal(menu.matches(':popover-open'), true, 'the opening release leaves it open'); assert.equal(row.getAttribute('data-menu-open'), 'true');
  await dispatch(button(menu, '重命名'), new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
  assert.equal(menu.matches(':popover-open'), true, 'pressing inside leaves it open'); assert.equal(row.getAttribute('data-menu-open'), 'true');
  await dispatch(outside, new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
  assert.equal(row.hasAttribute('data-menu-open'), false); assert.equal(menu.matches(':popover-open'), false, 'a later outside press closes it');
  assert.deepEqual(listeners(), [], 'every document listener the row added is removed after the outside press');
  await openMenu(row);
  assert.deepEqual(listeners(), open);
  await view.unmount();
  assert.equal(menu.matches(':popover-open'), false, 'unmounting hides it');
  assert.deepEqual(listeners(), [], 'every document listener the row added is removed after unmount');
});

test('sidebar rename conflict displays the exact server reason and details without closing', async t => {
  let closed = false, writes = 0;
  const view = await mount(React.createElement(load('RenameDialog.jsx'), { name: 'Old', errorText: profileError, onSave: async () => { writes++; throw Object.assign(new Error('agent roster is invalid'), { details: ['name already used in another workspace'] }); }, onClose() { closed = true; } }));
  t.after(view.unmount);
  const dialog = view.container.querySelector('dialog.rename-dialog'), input = dialog.querySelector('input'), form = dialog.querySelector('form');
  await type(input, 'Conflict');
  await act(async () => { form.requestSubmit(); form.requestSubmit(); }); await settled();
  assert.equal(writes, 1);
  assert.equal(closed, false); assert.match(text(dialog), /agent roster is invalid/); assert.match(text(dialog), /name already used in another workspace/);
  assert.equal(input.value, 'Conflict');
});
