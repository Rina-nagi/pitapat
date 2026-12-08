import test from 'node:test';
import assert from 'node:assert/strict';
import { attachTerminalClipboardKeys } from '../src/terminalClipboardKeys.js';

function fixture(platform, selection = '', disableStdin = false) {
  let handler;
  const calls = { written: [], read: 0, pasted: [], data: [], errors: [], cleared: 0, prevented: 0 };
  const terminal = { options: { disableStdin }, getSelection: () => selection, clearSelection() { selection = ''; calls.cleared++; }, paste: text => calls.pasted.push(text), attachCustomKeyEventHandler: fn => { handler = fn; } };
  const clipboard = { async writeText(text) { calls.written.push(text); }, async readText() { calls.read++; return 'first\nsecond'; } };
  const dispose = attachTerminalClipboardKeys(terminal, { platform, clipboard, onError: error => calls.errors.push(error.message) });
  return { calls, terminal, clipboard, dispose, select: text => { selection = text; }, async key(key, extra = {}) {
    const event = { type: 'keydown', key, ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, preventDefault() { calls.prevented++; }, ...extra };
    const allowed = handler(event);
    if (allowed && event.type === 'keydown' && event.ctrlKey && !event.altKey && !event.metaKey && !terminal.options.disableStdin) calls.data.push(String.fromCharCode(key.toUpperCase().charCodeAt(0) - 64));
    await Promise.resolve();
    await Promise.resolve();
    return allowed;
  } };
}

for (const platform of ['Win32', 'Linux x86_64', 'MacIntel']) {
  for (const selection of ['', '选中的\n文字']) {
    for (const [key, shiftKey] of [['c', false], ['v', false], ['C', true], ['V', true], ['d', false], ['w', false], ['l', false], ['r', false]]) {
      test(`${platform} selection=${!!selection} Ctrl${shiftKey ? '+Shift' : ''}+${key}`, async () => {
        const f = fixture(platform, selection), nonMac = !platform.startsWith('Mac');
        const copy = nonMac && key.toLowerCase() === 'c' && !!selection, paste = nonMac && key.toLowerCase() === 'v';
        const intercepted = copy || paste || nonMac && key === 'C';
        assert.equal(await f.key(key, { shiftKey }), !intercepted);
        assert.deepEqual(f.calls.data, intercepted ? [] : [String.fromCharCode(key.toUpperCase().charCodeAt(0) - 64)]);
        assert.deepEqual(f.calls.written, copy ? [selection] : []);
        assert.deepEqual(f.calls.pasted, paste ? ['first\nsecond'] : []);
        assert.equal(f.calls.read, paste ? 1 : 0); assert.equal(f.calls.cleared, copy ? 1 : 0);
        assert.equal(f.calls.prevented, intercepted ? 1 : 0); assert.deepEqual(f.calls.errors, []);
      });
    }
  }
}

test('Meta/Cmd, Alt, plain keys and non-keydown events are not intercepted or copied twice', async () => {
  for (const extra of [{ metaKey: true }, { altKey: true }, { ctrlKey: false }, { type: 'keyup' }, { type: 'keypress' }]) {
    for (const key of ['c', 'v']) {
      const f = fixture('Win32', 'selection');
      assert.equal(await f.key(key, extra), true);
      assert.deepEqual(f.calls.written, []); assert.equal(f.calls.read, 0); assert.equal(f.calls.prevented, 0);
    }
  }
  for (const key of ['c', 'v']) {
    const f = fixture('MacIntel', 'selection');
    assert.equal(await f.key(key, { ctrlKey: false, metaKey: true }), true);
    assert.equal(f.calls.prevented, 0); assert.deepEqual(f.calls.written, []); assert.equal(f.calls.read, 0);
  }
});

test('read-only views copy selected text but do not read/paste or send Ctrl+C', async () => {
  const f = fixture('Win32', 'log line', true);
  await f.key('c'); assert.deepEqual(f.calls.written, ['log line']); assert.equal(f.calls.cleared, 1);
  for (const key of ['c', 'v', 'V']) await f.key(key, { shiftKey: key === 'V' });
  assert.equal(f.calls.read, 0); assert.deepEqual(f.calls.pasted, []); assert.deepEqual(f.calls.data, []);
});

test('clipboard refusal or missing browser API retains the selection and reports the error without control bytes', async () => {
  for (const key of ['c', 'v']) {
    for (const unavailable of [false, true]) {
      const f = fixture('Win32', 'keep me'), method = key === 'c' ? 'writeText' : 'readText';
      f.clipboard[method] = unavailable ? undefined : async () => { throw Error('denied'); };
      assert.equal(await f.key(key), false);
      assert.equal(f.calls.cleared, 0); assert.equal(f.calls.errors.length, 1); assert.match(f.calls.errors[0], key === 'v' ? /^粘贴失败/ : unavailable ? /不支持写入剪贴板/ : /剪贴板暂时不可用/);
      assert.deepEqual(f.calls.data, []); assert.deepEqual(f.calls.pasted, []);
    }
  }
});

test('copy completion does not clear a later selection, and disposal ignores late clipboard results', async () => {
  for (const dispose of [false, true]) {
    const f = fixture('Win32', 'original'); let resolve;
    f.clipboard.writeText = () => new Promise(done => { resolve = done; });
    await f.key('c');
    if (dispose) f.dispose(); else f.select('new selection');
    resolve(); await Promise.resolve(); await Promise.resolve(); assert.equal(f.calls.cleared, 0);
  }
  const f = fixture('Win32'); let reject;
  f.clipboard.readText = () => new Promise((_resolve, fail) => { reject = fail; });
  await f.key('v'); f.dispose(); reject(Error('late failure')); await Promise.resolve();
  assert.deepEqual(f.calls.errors, []); assert.deepEqual(f.calls.pasted, []);
});

test('a read started while writable cannot paste after the view ends or is disposed', async () => {
  for (const dispose of [false, true]) {
    const f = fixture('Linux x86_64'); let resolve;
    f.clipboard.readText = () => new Promise(done => { resolve = done; });
    await f.key('v');
    if (dispose) f.dispose(); else f.terminal.options.disableStdin = true;
    resolve('late'); await Promise.resolve(); assert.deepEqual(f.calls.pasted, []);
  }
});
