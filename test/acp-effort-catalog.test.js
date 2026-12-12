'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { rig } = require('./fixtures/acp-effort-rig.cjs');

const catalog = [
  { model_id: 'model-a', model_name: 'Model A', context_window_tokens: 200000 },
  { model_id: 'model-empty', model_name: 'Empty', context_window_tokens: 8000 },
];
const settings = { catalogModels: catalog, effortModels: { 'model-a': ['none', 'low', 'high'], 'model-empty': [] } };
const queries = r => r.readLog().filter(row => row.kind === 'agent');

for (const provider of ['kiro', 'antigravity']) test(`${provider}: real LoginService shares one query, persists reported levels, and reopens without a process`, async t => {
  const r = rig(t, provider, provider === 'kiro' ? settings : { standardModels: { 'model-a': ['low', 'high'], 'model-empty': [] } });
  const results = await Promise.all([r.login.listModels(provider), r.login.listModels(provider), r.login.listModels(provider)]);
  assert.deepEqual(results[0].map(model => [model.id, model.thinkingLevels]), provider === 'kiro'
    ? [['model-a', ['none', 'low', 'high']], ['model-empty', []]] : [['model-a', ['low', 'high']], ['model-empty', []]]);
  assert.deepEqual(results[1], results[0]); assert.deepEqual(results[2], results[0]);
  assert.equal(queries(r).length, 1);
  assert.equal(r.readLog().some(row => row.value?.method === 'session/prompt'), false);
  const persisted = JSON.parse(fs.readFileSync(path.join(r.root, 'acp-models', provider, 'catalog.json'), 'utf8'));
  assert.deepEqual(persisted.records['model-a'].model.thinkingLevels, results[0][0].thinkingLevels);
  await r.login.destroy();
  const reopened = r.openService();
  assert.deepEqual(await reopened.listModels(provider), results[0]);
  assert.equal(queries(r).length, 1);
});

test('Kiro program changes and new model IDs each refresh, failed queries never replace the cache', async t => {
  const r = rig(t, 'kiro', settings);
  await r.login.listModels('kiro');
  const stat = fs.statSync(r.command); fs.utimesSync(r.command, stat.atime, new Date(stat.mtimeMs + 2000));
  await r.login.listModels('kiro'); assert.equal(queries(r).length, 2);
  r.update({ catalogModels: [...catalog, { model_id: 'model-new', model_name: 'New' }], effortModels: { ...settings.effortModels, 'model-new': ['max'] } });
  assert.deepEqual((await r.login.listModels('kiro')).at(-1).thinkingLevels, ['max']);
  assert.equal(queries(r).length, 3);
  const file = path.join(r.root, 'acp-models', 'kiro', 'catalog.json'), bytes = fs.readFileSync(file);
  const changed = fs.statSync(r.command); fs.utimesSync(r.command, changed.atime, new Date(changed.mtimeMs + 2000));
  r.update({ blocked: true });
  assert.ok((await r.login.listModels('kiro')).every(model => !model.thinkingLevels.length));
  assert.deepEqual(fs.readFileSync(file), bytes);
  r.update({ blocked: false });
  assert.deepEqual((await r.login.listModels('kiro'))[0].thinkingLevels, ['none', 'low', 'high']);
  assert.equal(queries(r).length, 5);
});

test('Antigravity session failure reports models unavailable without falling back to legacy CLI IDs', async t => {
  const r = rig(t, 'antigravity', { blocked: true });
  await assert.rejects(r.login.listModels('antigravity'), error => error.code === 'acp_models_unavailable');
  assert.equal(fs.existsSync(path.join(r.root, 'acp-models', 'antigravity', 'catalog.json')), false);
  r.update({ blocked: false, standardModels: { 'real-model': ['low'] } });
  assert.deepEqual((await r.login.listModels('antigravity')).map(model => model.id), ['real-model']);
  assert.equal(queries(r).length, 2);
});

test('Kiro context-window reads use the original catalog without querying effort', async t => {
  const r = rig(t, 'kiro', settings);
  const window = await r.start();
  await r.until(() => window.runtime.contextWindow, value => value === 200000);
  assert.equal(queries(r).length, 1, 'only the actual window process exists, no effort probe');
  assert.ok(r.readLog().some(row => row.kind === 'models'));
});
