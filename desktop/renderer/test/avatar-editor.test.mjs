import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, button, click, dispatch, failOnConsoleErrors, load, mount, replaceGlobal, settled, text, type } from './dom-harness.mjs';

failOnConsoleErrors();

function paint(t, { decode = async () => {} } = {}) {
  const previews = [], exports = [], encodes = [], reads = [], closes = [];
  const png = new Blob(['edited PNG'], { type: 'image/png' });
  const bitmap = { width: 512, height: 512, close() { closes.push('bitmap'); } };
  const picked = { width: 640, height: 480, close() { closes.push('picked'); } };
  const context = draws => ({ clearRect() {}, scale() {}, beginPath() {}, arc() {}, clip() {}, drawImage: (...args) => draws.push(args) });
  const preview = context(previews), exported = context(exports);
  replaceGlobal(t, 'Image', class { decode() { reads.push(this.src); return decode(); } });
  replaceGlobal(t, 'createImageBitmap', async (_source, options) => options ? picked : bitmap);
  t.mock.method(HTMLCanvasElement.prototype, 'getContext', function () { return this.isConnected ? preview : exported; });
  t.mock.method(HTMLCanvasElement.prototype, 'toBlob', function (callback, mime) { encodes.push(mime); callback(png); });
  return { previews, exports, encodes, reads, closes, png, bitmap, picked };
}

async function editorWithCurrent(t, src, decode, write = async () => {}) {
  const painted = paint(t, { decode }), saves = [];
  const view = await mount(React.createElement(load('AvatarEditor.jsx'), { name: 'Example', src, onSave: async value => { saves.push(value); await write(); }, onClose: () => painted.closes.push('dialog') }));
  t.after(view.unmount);
  const dialog = view.container.querySelector('dialog.avatar-dialog');
  return {
    ...painted, saves, view, dialog,
    button: label => button(dialog, label),
    range: () => dialog.querySelector('input[type="range"]'),
    canvas: () => dialog.querySelector('canvas'),
    alert: () => dialog.querySelector('[role="alert"]'),
    async pick(file) {
      const picker = dialog.querySelector('input[type="file"]');
      Object.defineProperty(picker, 'files', { configurable: true, value: [file] });
      await dispatch(picker, new Event('change', { bubbles: true }));
    },
  };
}

test('EditableAvatar opens its editor with the same image URL as the visible avatar', async t => {
  const src = 'blob:existing', painted = paint(t);
  const view = await mount(React.createElement(load('EditableIdentity.jsx', 'EditableAvatar'), { src, name: 'Example', onSave() {} }));
  t.after(view.unmount);
  assert.equal(view.container.querySelector('button.editable-avatar img').getAttribute('src'), src);
  assert.equal(view.container.querySelector('dialog.avatar-dialog') === null, true);
  await click(button(view.container, '更换Example的头像')); await settled();
  assert.ok(view.container.querySelector('dialog.avatar-dialog'), 'clicking the avatar opens its editor');
  assert.deepEqual(painted.reads, [src]);
});

test('opening with the current image lets the user zoom and save without choosing a file', async t => {
  const src = './assets/pitapat-chef.png';
  let decoded;
  const editor = await editorWithCurrent(t, src, () => new Promise(resolve => { decoded = resolve; }));
  assert.equal(editor.button('保存头像').disabled, true);
  await settled(() => decoded());
  assert.deepEqual(editor.reads, [src]);
  assert.equal(editor.button('保存头像').disabled, false);
  assert.equal(editor.range().disabled, false);
  const before = editor.previews.at(-1);
  assert.equal(before[0], editor.bitmap);
  await type(editor.range(), '2');
  await dispatch(editor.canvas(), new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  await click(editor.button('保存头像')); await settled();
  assert.equal(editor.exports.length, 1, 'saving draws the export canvas once');
  const cropped = editor.exports[0];
  assert.equal(cropped[0], editor.bitmap);
  assert.ok(cropped[3] > before[3], 'saved frame uses the larger zoom');
  assert.ok(cropped[1] > -(cropped[3] - before[3]) / 2, 'saved frame includes the keyboard pan');
  assert.deepEqual(editor.encodes, ['image/png']);
  assert.deepEqual(editor.saves, [editor.png]);
  assert.deepEqual(editor.closes, ['dialog']);
});

test('same-frame avatar saves write once, retain the crop on failure, and close only after success', async t => {
  let reject, writes = 0;
  const editor = await editorWithCurrent(t, 'blob:current', undefined, () => ++writes === 1 ? new Promise((_resolve, fail) => { reject = fail; }) : Promise.resolve());
  await settled();
  await type(editor.range(), '2');
  await dispatch(editor.canvas(), new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  const save = editor.button('保存头像');
  await act(async () => { save.click(); save.click(); });
  await settled(); assert.equal(editor.saves.length, 1); assert.deepEqual(editor.closes, []);
  assert.equal(editor.exports.length, 1); const crop = editor.exports[0];
  await settled(() => reject(Error('头像不能保存')));
  assert.equal(editor.range().value, '2'); assert.match(text(editor.alert()), /头像不能保存/);
  await click(editor.button('保存头像')); await settled();
  assert.equal(editor.exports.length, 2); assert.deepEqual(editor.exports[1], crop, 'the retry saves the same crop');
  assert.equal(editor.saves.length, 2); assert.deepEqual(editor.closes, ['dialog']); assert.deepEqual(editor.encodes, ['image/png', 'image/png'], 'the first save and the retry both encode PNG');
});

test('an unreadable current image leaves the picker available and does not announce an error', async t => {
  const editor = await editorWithCurrent(t, 'blob:missing', async () => { throw Error('cannot decode'); });
  await settled();
  assert.deepEqual(editor.reads, ['blob:missing']);
  assert.equal(text(editor.dialog.querySelector('.avatar-crop-placeholder')), '选一张喜欢的图片');
  assert.equal(editor.button('选择图片').disabled, false);
  assert.equal(editor.button('保存头像').disabled, true);
  assert.equal(editor.alert() === null, true);
  assert.deepEqual(editor.previews, []);
});

test('a late current avatar cannot overwrite a newly picked file', async t => {
  let finish;
  const editor = await editorWithCurrent(t, 'blob:old', () => new Promise(resolve => { finish = resolve; }));
  await editor.pick(new File(['picked'], 'picked.png', { type: 'image/png' })); await settled();
  assert.equal(editor.button('保存头像').disabled, false);
  assert.equal(editor.previews.at(-1)[0], editor.picked);
  await settled(() => finish());
  assert.deepEqual(editor.closes, ['bitmap']);
  assert.equal(editor.previews.at(-1)[0], editor.picked, 'the late image is not drawn over the picked one');
  await click(editor.button('保存头像')); await settled();
  assert.equal(editor.exports.length, 1); assert.equal(editor.exports[0][0], editor.picked);
});

test('decoding completed after closing the editor releases the bitmap without publishing it', async t => {
  let finish;
  const painted = paint(t, { decode: () => new Promise(resolve => { finish = resolve; }) });
  const view = await mount(React.createElement(load('EditableIdentity.jsx', 'EditableAvatar'), { src: 'blob:old', name: 'Example', onSave() {} }));
  t.after(view.unmount);
  const editor = () => view.container.querySelector('dialog.avatar-dialog');
  await click(button(view.container, '更换Example的头像'));
  assert.ok(editor(), 'clicking the avatar opens its editor');
  await click(button(editor(), '关闭头像编辑'));
  assert.equal(editor(), null, 'the close button takes the editor away');
  await settled(() => finish());
  assert.deepEqual(painted.closes, ['bitmap'], 'a published bitmap would be kept by the editor instead of closed');
});
