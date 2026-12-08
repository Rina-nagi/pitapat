import test from 'node:test';
import assert from 'node:assert/strict';
import { brainLabel } from '../src/brainLabel.js';

test('brain labels use one provider name rule and distinguish unspecified orders', () => {
  const providers = [{ id: 'openai', name: '不覆盖内置名' }, { id: 'magpie', name: 'magpie（码道）' }];
  assert.equal(brainLabel({ runner: 'pi', provider: 'openai', model: 'gpt-6.1-sol', effort: 'high' }, providers), 'OpenAI · gpt-6.1-sol · high');
  assert.equal(brainLabel({ runner: 'pi', provider: 'openai-codex', model: 'gpt-6.1-sol' }, providers), 'Codex（旧登录） · gpt-6.1-sol');
  assert.equal(brainLabel({ runner: 'claude', provider: 'claude', model: 'opus', effort: 'xhigh' }, providers), 'Claude · opus');
  assert.equal(brainLabel({ runner: 'claude', provider: 'claude', model: null, launchReady: true, modelRequired: false }, providers), 'Claude · 默认模型');
  assert.equal(brainLabel({ runner: 'pi', provider: 'magpie', model: 'codearts/deepseek-v4.1-flash', effort: 'high' }, providers), 'magpie（码道） · codearts/deepseek-v4.1-flash · high');
  assert.equal(brainLabel({ runner: 'pi', provider: 'other', model: 'custom' }, providers), 'other · custom');
  assert.equal(brainLabel({ runner: 'pi', provider: 'openai', model: 'sol' }, []), 'OpenAI · sol');
  for (const brain of [null, undefined, 'pi', [], false]) assert.equal(brainLabel(brain, providers), '没指定（开副窗时用工作区默认的）');
});
