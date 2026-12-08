'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { temporaryRoot } = require('./server-cli-fixture.cjs');

const AGENT = path.join(__dirname, 'fixtures/fake-acp-agent.js');

function listModels(t, controlText) {
  const { root, home } = temporaryRoot(t);
  const control = path.join(root, 'control.json');
  fs.writeFileSync(control, controlText);
  const env = { PATH: process.env.PATH, HOME: home, ACP_FIXTURE_CONTROL: control };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const child = spawn(process.execPath, [AGENT, '--list-models'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = new Promise(resolve => child.on('close', code => resolve({ code, stdout, stderr, at: Date.now() })));
  return { control, exited };
}

test('fake ACP agent reads the rewritten control file when it catches the test between truncate and write', async t => {
  const { control, exited } = listModels(t, '');
  await new Promise(resolve => setTimeout(resolve, 1000));
  fs.writeFileSync(control, JSON.stringify({ model: 'after-rewrite' }));
  const { code, stdout, stderr } = await exited;
  assert.equal(code, 0, stderr);
  assert.equal(JSON.parse(stdout).models[0].model_id, 'after-rewrite');
});

test('fake ACP agent fails loudly when the control file never becomes complete JSON', async t => {
  const started = Date.now();
  const { exited } = listModels(t, '{"model":"half');
  const { code, stderr, at } = await exited;
  assert.notEqual(code, 0);
  assert.match(stderr, /still incomplete after 2s \(14 chars\)/);
  assert.ok(at - started < 10_000, `took ${at - started}ms`);
});
