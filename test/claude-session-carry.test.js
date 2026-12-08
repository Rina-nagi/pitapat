'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  planCarry, accountOf,
} = require('../src/lib/claude-session-carry');

const otherAccount = { runner: 'claude', claudeHome: '/accounts/acc-b', claudeHomeExplicit: true };
const defaultAccount = { runner: 'claude', claudeHome: '/home/.claude', claudeHomeExplicit: false };

function plan({ config = otherAccount, prepared = { ok: true, config: defaultAccount }, hasContent = true } = {}) {
  return planCarry({ config, prepared, hasContent });
}

test('号没变：沿用这段会话，不算跨号', () => {
  const result = plan({ prepared: { ok: true, config: { ...otherAccount } } });
  assert.deepEqual([result.carried, result.crossedAccount], ['continued', false]);
});

test('默认号换到默认号：沿用这段会话', () => {
  const result = plan({ config: defaultAccount, prepared: { ok: true, config: { ...defaultAccount } } });
  assert.deepEqual([result.carried, result.crossedAccount], ['continued', false]);
});

test('跨 runner：从交接开始，不算跨号', () => {
  const result = plan({ prepared: { ok: true, config: { runner: 'pi', pi: { provider: 'p', model: 'm' } } } });
  assert.deepEqual([result.carried, result.crossedAccount], ['empty', false]);
});

test('号变了、窗口没有会话内容：也算跨号，从新会话开始（不接着旧号的会话号）', () => {
  const result = plan({ hasContent: false });
  assert.deepEqual([result.carried, result.crossedAccount], ['empty', true]);
});

test('换到另一个 Claude 号且有会话内容：从交接开始，标成跨号', () => {
  const result = plan();
  assert.deepEqual([result.carried, result.crossedAccount], ['empty', true]);
});

test('从另一个 Claude 号换回默认号：同样从交接开始', () => {
  const result = plan({ config: defaultAccount, prepared: { ok: true, config: otherAccount } });
  assert.deepEqual([result.carried, result.crossedAccount], ['empty', true]);
});

test('目标配置不合法：原样退回那一步的答复', () => {
  const refusal = { ok: false, status: 400, reason: 'invalid_mouse_config', body: { code: 'invalid_mouse_config' } };
  assert.equal(plan({ prepared: refusal }), refusal);
});

test('判号：默认号没有号名，显式号取目录名', () => {
  assert.equal(accountOf({ runner: 'claude' }), null);
  assert.equal(accountOf({ runner: 'claude', claudeHome: '/x/.claude', claudeHomeExplicit: false }), null);
  assert.equal(accountOf({ runner: 'claude', claudeHome: '/x/claude-accounts/acc-a', claudeHomeExplicit: true }), 'acc-a');
});