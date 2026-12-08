import test from 'node:test';
import assert from 'node:assert/strict';
import React, { StrictMode, Suspense, startTransition, useLayoutEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { act, load, mount, mountHook } from './dom-harness.mjs';

const { useSubmit, useSubmitEach } = load('useSubmit.js', '*');
const deferred = () => Promise.withResolvers();
const strict = { wrap: element => React.createElement(StrictMode, null, element) };

test('single submit takes the lock synchronously, clears old error, and releases before success', async () => {
  const h = await mountHook(useSubmit), first = deferred(), second = deferred();
  await act(async () => h.current.setError('old'));
  assert.equal(h.current.error, 'old');
  let calls = 0, accepted, skipped, retried;
  await act(async () => {
    const { run } = h.current;
    accepted = run(() => { calls++; return first.promise; }, { onSuccess: value => {
      assert.equal(value, false, 'a return value is not a rejection');
      retried = run(() => { calls++; return second.promise; });
    } });
    skipped = run(() => calls++, { onSuccess: () => assert.fail('skipped callback') });
  });
  assert.deepEqual({ pending: h.current.pending, error: h.current.error }, { pending: true, error: null });
  assert.deepEqual(await skipped, { ok: false, skipped: true });
  assert.equal(calls, 1);
  await act(async () => { first.resolve(false); assert.deepEqual(await accepted, { ok: true, value: false }); });
  assert.equal(h.current.pending, true);
  await act(async () => { second.resolve({ ok: false }); assert.deepEqual(await retried, { ok: true, value: { ok: false } }); });
  assert.equal(calls, 2);
  assert.equal(h.current.pending, false);
  await h.unmount();
});

for (const custom of [false, true]) test(`single submit returns the thrown value and shows ${custom ? 'the supplied error mapping' : 'safe default wording'}`, async () => {
  const reason = new Error('internal backend details');
  const h = await mountHook(useSubmit, custom ? { errorText: error => { assert.equal(error, reason); return '自订提示'; } } : undefined);
  let result;
  await act(async () => { result = await h.current.run(() => { throw reason; }, { onSuccess: () => assert.fail('failure callback') }); });
  assert.equal(result.ok, false);
  assert.equal(result.error, reason);
  assert.equal(h.current.pending, false);
  assert.equal(h.current.error, custom ? '自订提示' : '没保存成功，请再试一次。');
  await h.unmount();
});

test('keyed submissions block only the same key; reverse-order completion routes each callback to its own key', async () => {
  const h = await mountHook(useSubmitEach), a = deferred(), b = deferred(), results = [];
  const { run, isPending } = h.current;
  const callbacks = key => ({
    onSuccess: value => { assert.equal(isPending(key), false); results.push([key, value]); },
    onError: error => { assert.equal(isPending(key), false); results.push([key, error]); },
  });
  let first, second;
  await act(async () => {
    first = run('a', () => a.promise, callbacks('a'));
    second = run('b', () => b.promise, callbacks('b'));
  });
  assert.equal(isPending('a'), true);
  assert.equal(isPending('b'), true);
  await act(async () => assert.deepEqual(await run('a', () => assert.fail('duplicate action'), callbacks('a')), { ok: false, skipped: true }));
  await act(async () => { b.resolve('B'); assert.deepEqual(await second, { ok: true, value: 'B' }); });
  assert.equal(isPending('a'), true);
  const reason = new Error('A failed');
  await act(async () => { a.reject(reason); assert.equal((await first).error, reason); });
  assert.deepEqual(results, [['b', 'B'], ['a', reason]]);
  assert.equal(isPending('a'), false);
  await h.unmount();
});

for (const keyed of [false, true]) test(`${keyed ? 'keyed' : 'single'} submit survives Strict Mode effect replay and neither writes state nor calls back after unmount`, async t => {
  const errors = t.mock.method(console, 'error');
  const hook = keyed ? useSubmitEach : useSubmit;
  const start = (view, action, callbacks) => keyed ? view.current.run('ask', action, callbacks) : view.current.run(action, callbacks);
  const pending = view => keyed ? view.current.isPending('ask') : view.current.pending;
  const h = await mountHook(hook, { scope: ['desk', true], errorText: () => assert.fail('late failure formatted after unmount') }, strict);
  const failed = deferred();
  const reason = new Error('late rejection'), outcomes = [];
  const callbacks = { onSuccess: value => outcomes.push(value), onError: error => outcomes.push(error) };
  let rejected, controls;
  await act(async () => { rejected = start(h, next => { controls = next; return failed.promise; }, callbacks); });
  assert.equal(pending(h), true);
  if (keyed) assert.equal(controls.signal.aborted, false);
  await h.unmount();
  if (keyed) assert.equal(controls.signal.aborted, true);
  const renders = h.renders;
  failed.reject(reason);
  const failure = await rejected;
  assert.equal(failure.ok, false);
  assert.equal(failure.error, reason);
  assert.deepEqual(outcomes, []);
  assert.equal(h.renders, renders);
  if (keyed) assert.equal(pending(h), false);

  const next = await mountHook(hook), gate = deferred();
  let success;
  await act(async () => { success = start(next, () => gate.promise, callbacks); });
  await next.unmount();
  const beforeSuccess = next.renders;
  gate.resolve('saved');
  assert.deepEqual(await success, { ok: true, value: 'saved' });
  assert.deepEqual(outcomes, []);
  assert.equal(next.renders, beforeSuccess);
  if (keyed) assert.equal(pending(next), false);
  assert.equal(errors.mock.callCount(), 0);
});

test('a scope change aborts in-flight writes, releases the lock at once, and late replies neither call back nor release the new lock', async () => {
  const changes = [], outcomes = [], old = deferred(), fresh = deferred();
  const h = await mountHook(useSubmitEach, { scope: ['companion', true], onPendingChange: value => changes.push(value) });
  let first, late;
  await act(async () => { late = h.current.run('save', controls => { first = controls; return old.promise; }, { onSuccess: value => outcomes.push(value), onError: error => outcomes.push(error) }); });
  assert.equal(h.current.isPending('save'), true);
  assert.equal(first.current(), true);
  await h.rerender({ scope: ['desk', true] });
  assert.equal(first.signal.aborted, true);
  assert.equal(first.current(), false);
  assert.equal(h.current.isPending('save'), false);
  assert.deepEqual(changes, [true, false]);
  let second, next;
  await act(async () => { next = h.current.run('save', controls => { second = controls; return fresh.promise; }, { onSuccess: value => outcomes.push(value) }); });
  assert.equal(second.signal.aborted, false);
  await act(async () => { old.resolve('old'); assert.deepEqual(await late, { ok: true, value: 'old' }); });
  assert.deepEqual(outcomes, []);
  assert.equal(h.current.isPending('save'), true);
  assert.deepEqual(changes, [true, false, true]);
  await act(async () => { fresh.resolve('new'); await next; });
  assert.deepEqual(outcomes, ['new']);
  assert.deepEqual(changes, [true, false, true, false]);
  assert.equal(h.current.isPending('save'), false);
  await h.unmount();
});

for (const next of [['companion'], undefined]) test(`a scope that ${next ? 'loses a value' : 'goes away'} still ends the old one`, async () => {
  const changes = [], outcomes = [], old = deferred();
  const h = await mountHook(useSubmitEach, { scope: ['companion', true], onPendingChange: value => changes.push(value) });
  let first, late;
  await act(async () => { late = h.current.run('save', controls => { first = controls; return old.promise; }, { onSuccess: value => outcomes.push(value) }); });
  await h.rerender({ scope: next });
  assert.equal(first.signal.aborted, true);
  assert.equal(h.current.isPending('save'), false);
  assert.deepEqual(changes, [true, false]);
  await act(async () => { old.resolve('old'); await late; });
  assert.deepEqual(outcomes, []);
  assert.deepEqual(changes, [true, false]);
  await h.unmount();
});

test('a render React throws away does not end the scope that is still on screen', async () => {
  const changes = [], outcomes = [], attempts = [], commits = [], old = deferred(), never = new Promise(() => {});
  let lock, update;
  function Screen({ screen }) {
    const submit = useSubmitEach({ scope: [screen.name, true], onPendingChange: value => changes.push(value) });
    useLayoutEffect(() => { lock = submit; commits.push(screen.name); });
    attempts.push(screen.name);
    if (screen.trial) throw never;
    return null;
  }
  function App() {
    const [screen, setScreen] = useState({ name: 'desk' });
    update = setScreen;
    return React.createElement(Suspense, { fallback: null }, React.createElement(Screen, { screen }));
  }
  const view = await mount(React.createElement(App));
  let first, done;
  await act(async () => { done = lock.run('save', controls => { first = controls; return old.promise; }, { onSuccess: value => outcomes.push(value) }); });
  await act(async () => startTransition(() => update({ name: 'guest', trial: true })));
  assert.ok(attempts.includes('guest'), 'React tried the guest render');
  await act(async () => flushSync(() => update({ name: 'desk' })));
  assert.equal(commits.includes('guest'), false);
  assert.equal(lock.isPending('save'), true);
  assert.equal(first.signal.aborted, false);
  assert.equal(first.current(), true);
  await act(async () => { old.resolve('kept'); await done; });
  assert.deepEqual(outcomes, ['kept']);
  assert.deepEqual(changes, [true, false]);
  await view.unmount();
});
