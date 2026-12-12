'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { rig } = require('./fixtures/acp-effort-rig.cjs');

const settings = { catalogModels: [{ model_id: 'model-a', model_name: 'A', context_window_tokens: 200000 }, { model_id: 'model-empty' }],
  effortModels: { 'model-a': ['none', 'low', 'high'], 'model-empty': [] } };
const methods = r => r.readLog().filter(row => row.direction === 'in').map(row => row.value.method);
const started = r => r.readLog().filter(row => row.kind === 'agent');

async function chat(window, text = 'effort-ready-proof') {
  const result = await window.runtime.send(text);
  assert.equal(result.text, text);
}

test('C001: unknown record does not pass effort, warns and backfills; the next real window passes it', async t => {
  const r = rig(t, 'kiro', settings);
  const first = await r.start({ effort: 'low' });
  assert.equal(first.runtime.runner.spawnArgs.args.includes('--effort'), false);
  assert.equal(first.flows.filter(row => row.text === '还没读到 model-a 的推理档位，这次按默认跑').length, 1);
  await chat(first);
  await r.until(() => fs.existsSync(path.join(r.root, 'acp-models', 'kiro', 'catalog.json')), Boolean);
  const second = await r.start({ effort: 'low' });
  const args = second.runtime.runner.spawnArgs.args;
  assert.equal(args[args.indexOf('--effort') + 1], 'low');
  assert.equal(second.flows.some(row => /推理档位|实际用的是/.test(row.text)), false);
  await chat(second);
});

test('C001: a PATH-resolved Kiro window backfills without opening the model picker', async t => {
  const r = rig(t, 'kiro', settings), previousPath = process.env.PATH;
  process.env.PATH = `${r.bin}${path.delimiter}${previousPath}`;
  t.after(() => { process.env.PATH = previousPath; });
  const first = await r.start({ effort: 'low', command: 'kiro-cli' });
  assert.equal(first.runtime.runner.spawnArgs.args.includes('--effort'), false);
  await chat(first);
  await r.until(() => fs.existsSync(path.join(r.root, 'acp-models', 'kiro', 'catalog.json')), Boolean);
  const second = await r.start({ effort: 'low', command: 'kiro-cli' });
  const args = second.runtime.runner.spawnArgs.args;
  assert.equal(args[args.indexOf('--effort') + 1], 'low');
  await chat(second);
});

test('C001: an older program record is still authoritative at synchronous Kiro spawn', async t => {
  const r = rig(t, 'kiro', settings);
  await r.login.listModels('kiro');
  const file = path.join(r.root, 'acp-models', 'kiro', 'catalog.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.records['model-a'].program = 'older-program';
  fs.writeFileSync(file, JSON.stringify(saved));
  const count = started(r).length;
  const window = await r.start({ effort: 'none' });
  assert.equal(window.runtime.runner.spawnArgs.args[window.runtime.runner.spawnArgs.args.indexOf('--effort') + 1], 'none');
  assert.equal(started(r).length, count + 1, 'old record does not force a pre-spawn probe');
  await chat(window);
});

test('Kiro unselected and unoffered efforts are not passed; the empty model still chats', async t => {
  const r = rig(t, 'kiro', settings);
  await r.login.listModels('kiro');
  const plain = await r.start();
  assert.equal(plain.runtime.runner.spawnArgs.args.includes('--effort'), false);
  assert.equal(plain.flows.some(row => /推理档位/.test(row.text)), false);
  const unsupported = await r.start({ model: 'model-empty', effort: 'max' });
  assert.equal(unsupported.runtime.runner.spawnArgs.args.includes('--effort'), false);
  assert.equal(unsupported.flows.filter(row => row.text === 'model-empty 不认推理档位 max，按 Kiro 默认的跑').length, 1);
  await chat(unsupported);
});

for (const reply of [null, 'high']) test(`C002 Kiro readback ${reply}: honest one-line warning and no restart`, async t => {
  const r = rig(t, 'kiro', { ...settings, effortReply: reply });
  await r.login.listModels('kiro');
  const count = started(r).length, previousMethods = methods(r).length;
  const window = await r.start({ effort: 'low' });
  const expected = reply ? '要的是 low，Kiro 实际用的是 high' : 'model-a 不认推理档位 low，按 Kiro 默认的跑';
  await r.until(() => window.flows, rows => rows.some(row => row.text === expected));
  assert.equal(window.flows.filter(row => row.text === expected).length, 1);
  await chat(window);
  assert.equal(started(r).length, count + 1);
  assert.equal(methods(r).slice(previousMethods).includes('session/set_model'), false);
});

for (const resume of [false, true]) test(`Antigravity ${resume ? 'load' : 'new'} sets model then effort before ready`, async t => {
  const r = rig(t, 'antigravity', { standardModels: { 'model-a': ['low', 'high'], 'model-empty': [] } });
  const window = await r.start({ effort: 'low', ...(resume ? { resume: 'existing-session' } : {}) });
  const calls = methods(r);
  assert.ok(calls.indexOf('session/set_model') > calls.indexOf(resume ? 'session/load' : 'session/new'));
  assert.ok(calls.indexOf('session/set_config_option') > calls.indexOf('session/set_model'));
  assert.equal(window.flows.some(row => /不认推理档位|实际用的是/.test(row.text)), false);
  assert.equal(window.runtime.runner.spawnArgs.args.includes('--effort'), false);
  await chat(window);
});

for (const scenario of [
  { name: 'missing', effortReply: null }, { name: 'error', effortError: true }, { name: 'different', effortReply: 'high' },
]) test(`C002 Antigravity ${scenario.name}: ready, one honest line, no restart or reset`, async t => {
  const r = rig(t, 'antigravity', { standardModels: { 'model-a': ['low', 'high'] }, ...scenario });
  const window = await r.start({ effort: 'low' });
  const expected = scenario.name === 'different' ? '要的是 low，Antigravity 实际用的是 high' : 'model-a 不认推理档位 low，按 Antigravity 默认的跑';
  assert.equal(window.flows.filter(row => row.text === expected).length, 1);
  await chat(window);
  assert.equal(started(r).length, 1);
  assert.equal(methods(r).filter(method => method === 'session/set_model').length, 1);
});
