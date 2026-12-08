import assert from 'node:assert/strict';
import test from 'node:test';
import { copyText } from '../src/copyText.js';
import { act, load, mountHook } from './dom-harness.mjs';

const useCopyText = load('useCopyText.js');
const deferred = () => Promise.withResolvers();
const rejected = error => ({ writeText: async () => { throw error; } });
const permission = Object.assign(new Error('internal detail'), { name: 'NotAllowedError' });
const denied = '没复制上：浏览器没有允许写入剪贴板';

test('成功只认注入对象的写入回执；三种失败不泄出原始异常文字', async () => {
  const clipboard = { async writeText(value) { assert.equal(this, clipboard); assert.equal(value, '原文\n保留空行'); } };
  assert.deepEqual(await copyText('原文\n保留空行', clipboard), { ok: true, message: '已复制' });
  for (const [value, reason] of [
    [null, '没复制上：这个地址或浏览器不支持写入剪贴板'],
    [rejected(permission), denied],
    [rejected(Error('/private/clipboard-detail')), '没复制上：剪贴板暂时不可用'],
  ]) assert.deepEqual(await copyText('文字', value), { ok: false, message: reason });
});

async function fixture(t, clipboard) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const view = await mountHook(({ target }) => useCopyText([target], { clipboard }), { target: 'first' });
  t.after(view.unmount);
  return Object.assign(view, { tick: ms => act(async () => t.mock.timers.tick(ms)) });
}

test('成功留满两秒，失败不计时，再次复制时清掉旧结果', async t => {
  let reply = () => Promise.resolve();
  const view = await fixture(t, { writeText: () => reply() });
  await act(() => view.current.copy('first'));
  assert.equal(view.current.notice, '已复制');
  await view.tick(1999); assert.equal(view.current.notice, '已复制');
  await view.tick(1); assert.equal(view.current.notice, '');
  reply = () => Promise.reject(permission);
  await act(() => view.current.copy('next'));
  await view.tick(5000); assert.equal(view.current.notice, denied);
  const gate = deferred();
  reply = () => gate.promise;
  let next;
  await act(async () => { next = view.current.copy('retry'); });
  assert.deepEqual({ notice: view.current.notice, busy: view.current.busy }, { notice: '', busy: true });
  await act(async () => { gate.resolve(); await next; });
  assert.equal(view.current.notice, '已复制');
});

for (const firstFails of [false, true]) test(`两次复制乱序：第一次${firstFails ? '失败' : '成功'}都不能覆盖第二次`, async t => {
  const first = deferred(), second = deferred();
  const view = await fixture(t, { writeText: value => value === 'first' ? first.promise : second.promise });
  let a, b;
  await act(async () => { const { copy } = view.current; a = copy('first'); b = copy('second'); });
  await act(async () => { if (firstFails) second.resolve(); else second.reject(permission); await b; });
  const notice = view.current.notice, renders = view.renders;
  assert.equal(notice, firstFails ? '已复制' : denied);
  await act(async () => { if (firstFails) first.reject(permission); else first.resolve(); await a; });
  assert.equal(view.renders, renders);
  assert.equal(view.current.notice, notice);
});

test('换对象后屏蔽旧回执；卸载后写入回执和已设计时器都不再设状态', async t => {
  const errors = t.mock.method(console, 'error');
  const first = deferred(), last = deferred(), reports = [];
  const view = await fixture(t, { writeText: value => value === 'instant' ? Promise.resolve() : value === 'first' ? first.promise : last.promise });
  let old;
  await act(async () => { old = view.current.copy('first'); });
  await view.rerender({ target: 'second' });
  await act(() => view.current.copy('instant'));
  await act(async () => { first.reject(permission); await old; });
  assert.equal(view.current.notice, '已复制');
  let late;
  await act(async () => { late = view.current.copy('last', { report: result => reports.push(result) }); });
  await view.unmount();
  const renders = view.renders;
  last.resolve(); await late; await view.tick(2000);
  assert.deepEqual(reports, []);
  assert.equal(view.renders, renders);
  assert.equal(errors.mock.callCount(), 0);
});
