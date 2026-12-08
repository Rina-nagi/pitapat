import test from 'node:test';
import assert from 'node:assert/strict';
import { isComposing, holdComposingEnter } from '../src/imeComposition.js';

test('composition is read from native events, React events and the IME keyCode', () => {
  assert.equal(isComposing({ isComposing: true }), true);
  assert.equal(isComposing({ nativeEvent: { isComposing: true } }), true);
  assert.equal(isComposing({ keyCode: 229, nativeEvent: { isComposing: false } }), true);
  assert.equal(isComposing({ key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false } }), false);
  assert.equal(isComposing({ key: 'Enter' }), false);
});

test('only Enter during composition is held', () => {
  const held = event => { let prevented = false; holdComposingEnter({ ...event, preventDefault() { prevented = true; } }); return prevented; };
  assert.equal(held({ key: 'Enter', nativeEvent: { isComposing: true } }), true);
  assert.equal(held({ key: 'Enter', keyCode: 229 }), true);
  assert.equal(held({ key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false } }), false);
  assert.equal(held({ key: 'a', nativeEvent: { isComposing: true } }), false);
});
