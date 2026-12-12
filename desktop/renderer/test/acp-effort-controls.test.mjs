import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { mount, load, settle, click, failOnConsoleErrors } from './dom-harness.mjs';

failOnConsoleErrors();
const ModelControls = load('ModelControls.jsx');

for (const provider of ['kiro', 'antigravity']) test(`${provider} card reads efforts through its original model list and shows only current-model choices`, async t => {
  const saves = [], calls = [];
  const levels = provider === 'kiro' ? ['none', 'low', 'high'] : ['low', 'xhigh'];
  const models = [{ id: 'with-effort', name: 'With effort', thinkingLevels: levels }, { id: 'empty-effort', name: 'Without effort', thinkingLevels: [] }];
  const client = { revision: () => 0, async api(route) { calls.push(route); return { models }; } };
  const props = { runner: 'acp', provider, client, capabilities: { modelSelection: true, modelRequired: false },
    model: 'with-effort', effort: levels[0], ready: true, async onSave(value) { saves.push(value); return value; } };
  const h = await mount(React.createElement(ModelControls, props)); t.after(h.unmount);
  await settle();
  assert.equal(calls.filter(route => route.startsWith('/api/login/models?')).length, 1);
  const trigger = () => h.container.querySelector('[data-choice="effort"]');
  assert.ok(trigger()); await click(trigger());
  const offered = [...h.container.querySelectorAll('.effort .choice-option')];
  assert.deepEqual(offered.map(node => node.querySelector('span').textContent), ['默认', ...levels]);
  await click(offered.find(node => node.querySelector('span').textContent === levels.at(-1)));
  assert.deepEqual(saves, [{ effort: levels.at(-1) }]);
  await h.rerender(React.createElement(ModelControls, { ...props, model: 'empty-effort' }));
  assert.equal(trigger(), null);
  await h.rerender(React.createElement(ModelControls, { ...props, model: '' }));
  assert.equal(trigger(), null);
});
