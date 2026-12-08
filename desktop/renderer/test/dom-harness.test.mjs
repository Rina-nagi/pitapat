import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import React from 'react';
import { consoleErrorText, countedConsoleErrors, failOnConsoleErrors, listenerLedger, mount, replaceGlobal } from './dom-harness.mjs';

failOnConsoleErrors();

test('replaceGlobal puts back what was there and removes what was not', async t => {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'IntersectionObserver');
  await t.test('while replaced', inner => {
    replaceGlobal(inner, 'IntersectionObserver', undefined);
    replaceGlobal(inner, 'replaceGlobalProbe', 1);
    assert.equal(globalThis.IntersectionObserver, undefined);
    assert.equal(globalThis.replaceGlobalProbe, 1);
  });
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'IntersectionObserver'), before);
  assert.equal(Object.hasOwn(globalThis, 'replaceGlobalProbe'), false);
});

test('console guard passes a Symbol through to console.error and counts it as printed', () => {
  assert.doesNotThrow(() => console.error(Symbol('diagnostic')));
  assert.deepEqual(countedConsoleErrors().map(consoleErrorText), ['Symbol(diagnostic)']);
  console.error.mock.resetCalls();
});

test('console guard skips only Node experimental warnings and iframe notices', () => {
  console.error('(node:123) ExperimentalWarning: The MockTimers API is an experimental feature');
  console.error({ message: 'Iframe page loading is disabled.' });
  console.error('(node:123) [DEP0040] DeprecationWarning: The `punycode` module is deprecated.');
  console.error('Warning: %s needs a unique key', 'Row');
  console.error('React saw (node:123) ExperimentalWarning: not at the start');
  console.error({ message: Symbol('odd') });
  console.error(Object.create(null));
  assert.equal(console.error.mock.calls.length, 7);
  assert.deepEqual(countedConsoleErrors().map(consoleErrorText), [
    '(node:123) [DEP0040] DeprecationWarning: The `punycode` module is deprecated.',
    'Warning: Row needs a unique key',
    'React saw (node:123) ExperimentalWarning: not at the start',
    '{ message: Symbol(odd) }',
    '[Object: null prototype] {}',
  ]);
  console.error.mock.resetCalls();
});

test('a failed assert comparison with a happy-dom node fails at once, shows the node and points at the caller', () => {
  const script = `
import assert from 'node:assert/strict';
import looseAssert from 'node:assert';
await import(${JSON.stringify(new URL('./dom-harness.mjs', import.meta.url).href)});
const button = document.createElement('button');
button.setAttribute('aria-label', 'open notes');
button.textContent = 'notes';
const twin = button.cloneNode(true);
const label = document.createElement('span');
document.body.append(button, twin, label);
const list = [button];
const box = { open: button };
const order = Symbol('order');
const guarded = { get secret() { throw new Error('getter read'); } };
const own = new TypeError('own error');
const ownStack = own.stack;
const coerced = { valueOf() { throw 'not an Error'; } };
let reads = 0;
const flaky = { valueOf() { if (reads++) throw new Error('compared twice'); return 1; } };
const boxed = { ['__proto__']: button };
const outcome = check => {
  try { check(); return null; } catch (error) {
    return { name: error.name, code: error.code, message: String(error.message), at: String(error.stack).split('\\n').find(line => line.trimStart().startsWith('at '))?.trim() };
  }
};
process.stdout.write(JSON.stringify({
  same: outcome(() => {
    assert.equal(button, button);
    assert.strictEqual(list, list);
    looseAssert.equal(box, box);
    assert.deepEqual([button, label], [button, label]);
    assert.deepStrictEqual([button], [twin]);
    assert.strictEqual(guarded, guarded);
  }),
  missing: outcome(() => assert.equal(button, undefined)),
  other: outcome(() => assert.equal(button, label)),
  nested: outcome(() => assert.deepEqual({ open: [button] }, { open: [label] })),
  loose: outcome(() => looseAssert.equal(button, null)),
  sameBox: outcome(() => assert.notStrictEqual(box, box)),
  symbol: outcome(() => assert.deepStrictEqual({ [order]: 1, open: button }, { [order]: 2, open: button })),
  getter: outcome(() => assert.strictEqual(guarded, {})),
  plain: outcome(() => assert.equal(1, 2)),
  plainLoose: outcome(() => looseAssert.equal(1, 2)),
  ownError: outcome(() => assert.equal(button, null, own)),
  ownKept: own.stack === ownStack,
  thrown: (() => { try { looseAssert.equal(coerced, 1); } catch (error) { return error; } })(),
  once: outcome(() => looseAssert.equal(flaky, 2)),
  onceReads: reads,
  proto: outcome(() => assert.equal(boxed, null)),
  missingArgs: outcome(() => assert.strictEqual(1)),
}) + '\\n');
`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() === 'SYSTEMROOT'));
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20000, env });
  const { same, missingArgs, ownError, ownKept, thrown, onceReads, ...failures } = JSON.parse(output.split('\n')[0]);
  assert.equal(same, null);
  for (const [name, failed] of Object.entries(failures)) {
    assert.equal(failed?.code, 'ERR_ASSERTION', `${name} fails as an assertion: ${failed?.message}`);
    assert.match(failed.at ?? '', /\[eval1\]/, `${name} points at the line that called assert`);
  }
  const button = '<button aria-label="open notes">notes</button>';
  const { missing, other, nested, loose, sameBox, proto, plain, plainLoose } = failures;
  for (const failed of [missing, other, nested, loose, sameBox, proto]) assert.ok(failed.message.includes(button), failed.message);
  for (const failed of [other, nested]) assert.ok(failed.message.includes('<span></span>'), failed.message);
  assert.match(plain.message, /1 !== 2/);
  assert.equal(plainLoose.message, '1 == 2');
  assert.deepEqual([ownError?.name, ownError?.message], ['TypeError', 'own error']);
  assert.equal(ownKept, true, "a test's own Error keeps the stack it was made with");
  assert.equal(thrown, 'not an Error');
  assert.equal(onceReads, 1, 'a failed comparison runs once');
  assert.equal(missingArgs?.code, 'ERR_MISSING_ARGS');
});

test("listener ledger keeps the whole live table, matches type, function and phase, counts a repeated add once and leaves React's own document listener out", async t => {
  const listeners = await listenerLedger(t);
  const view = await mount(React.createElement('div'));
  t.after(view.unmount);
  assert.deepEqual(listeners(), [], "React's lasting selectionchange is not the code under test");
  const first = () => {}, second = () => {};
  document.addEventListener('keydown', first, { capture: true });
  document.addEventListener('keydown', first, true);
  document.addEventListener('scroll', second, { passive: true });
  assert.deepEqual(listeners(), ['keydown:true', 'scroll:false'], 'both ways of asking for capture name one listener');
  document.removeEventListener('scroll', second, true);
  document.removeEventListener('keydown', () => {}, true);
  assert.deepEqual(listeners(), ['keydown:true', 'scroll:false'], 'another phase or another function removes nothing');
  document.removeEventListener('keydown', first, true);
  document.removeEventListener('scroll', second, { capture: false });
  assert.deepEqual(listeners(), []);
});
