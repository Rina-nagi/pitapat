import test from 'node:test';
import assert from 'node:assert/strict';
import { applyAgentEvent, reconcileHistory } from '../src/messages.js';
const room = () => ({ id: 'one', messages: [], state: 'idle', active: null });
const rule = (hintTokens = 200000, hintOnlyWhenOff = true) => ({ modes: ['tokens'], fixedLimit: null, hintTokens, hintOnlyWhenOff });
const snapshot = (values = {}) => ({ type: 'status', localSessionId: 's1', washRule: rule(), autoWash: { enabled: false, by: 'tokens', limit: 200000 }, context: { tokens: 200000, window: 256000 }, compactions: 0, ...values });
const hints = r => r.messages.filter(m => m.washHint);

test('hint uses supplied rules: off-only, always, absent, below and unknown values', () => {
  const cases = [
    [{}, '上下文已达 200k，该洗脸啦'],
    [{ autoWash: { enabled: true } }, null],
    [{ autoWash: { enabled: true }, autoWashActive: false }, '上下文已达 200k，该洗脸啦'],
    [{ washRule: rule(800000, false), autoWash: { enabled: true }, context: { tokens: 800000 } }, '该洗脸了'],
    [{ washRule: rule(null, false) }, null],
    [{ context: { tokens: 199999 } }, null],
    [{ context: { tokens: null } }, null],
  ];
  for (const [values, expected] of cases) {
    const live = applyAgentEvent(room(), snapshot(values));
    assert.equal(hints(live).length, expected ? 1 : 0);
    if (expected) { assert.equal(hints(live)[0].text, expected); assert.equal(hints(live)[0].role, 'system'); }
  }
});

test('hint occurs once per local session across reads, reconnect history, settings and switching back', () => {
  let live = applyAgentEvent(room(), snapshot());
  const id = hints(live)[0].id;
  for (let i = 0; i < 3; i++) live = applyAgentEvent(live, snapshot());
  live.messages = reconcileHistory([], live.messages, 'one');
  live = applyAgentEvent(live, { type: 'context', tokens: null });
  live = applyAgentEvent(live, { type: 'context', tokens: 210000 });
  live = applyAgentEvent(live, { type: 'settings', autoWash: { enabled: false } });
  assert.equal(hints(live).length, 1); assert.equal(hints(live)[0].id, id);
  live = applyAgentEvent(live, { type: 'session', reason: 'new', localSessionId: 's2' });
  assert.equal(hints(live).length, 1); // never evaluate the previous session's tokens
  live = applyAgentEvent(live, { type: 'context', tokens: 200000 });
  assert.equal(hints(live).length, 2);
  live = applyAgentEvent(live, { type: 'session', reason: 'switch', localSessionId: 's1' });
  live = applyAgentEvent(live, { type: 'context', tokens: 200000 });
  assert.equal(hints(live).length, 2);
  assert.equal(hints(applyAgentEvent(room(), snapshot({ context: { tokens: 0 } }))).length, 0);
});

test('auto wash progress is named; skipped records the failure without a stale current-session claim', () => {
  let live = applyAgentEvent(room(), { type: 'wash', phase: 'start', auto: true });
  assert.match(live.wash.text, /自动洗脸/);
  live = applyAgentEvent(live, { type: 'wash', phase: 'skipped', auto: true, reason: 'busy' });
  assert.equal(live.wash, null);
  assert.equal(live.messages[0].washResult.phase, 'skipped');
  assert.match(live.messages[0].washResult.text, /自动洗脸没成/);
  assert.doesNotMatch(live.messages[0].washResult.text, /原会话还在|窗口锁住了/);
  assert.equal(live.sessionPending, false);
  assert.equal(live.messages.length, 1);
});
