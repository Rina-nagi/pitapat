import test from 'node:test';
import assert from 'node:assert/strict';
import { seatAgent } from '../src/crewSeats.js';

const cached = { id: 'w1', model: 'cached-from-previous-runner' };

test('an ACP seat shows the model from its acp block', () => {
  const seat = { runner: 'acp', model: null, modelProvider: 'kiro', acp: { provider: 'kiro', model: 'amazon-ergo' } };
  assert.equal(seatAgent(cached, seat).model, 'amazon-ergo');
});

test('an ACP seat without a model stays unknown instead of reusing the cached one', () => {
  for (const acp of [{ provider: 'kiro', model: null }, { provider: 'kiro', model: '' }, { provider: 'kiro' }]) {
    assert.equal(seatAgent(cached, { runner: 'acp', model: null, modelProvider: 'kiro', acp }).model, null);
  }
});

test('a pi seat still shows the model from its pi block', () => {
  const seat = { runner: 'pi', modelProvider: 'openai', pi: { sessionDir: '/tmp/s', provider: 'openai', model: 'gpt-6.2-sol' } };
  assert.equal(seatAgent(cached, seat).model, 'gpt-6.2-sol');
});

test('a Claude seat still shows its top-level model', () => {
  const seat = { runner: 'claude', model: 'claude-opus-5-5[1M]', modelProvider: 'claude', claudeHome: '/tmp/h' };
  assert.equal(seatAgent(cached, seat).model, 'claude-opus-5-5[1M]');
});
