'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { rig, companionRoster, until } = require('./fixtures/companion-home-address-rig.cjs');

async function prepared(t, roster = companionRoster()) {
  const h = await rig(t, { roster });
  for (const row of roster.agents) assert.equal((await h.warm(row.id)).status, 200);
  return h;
}

test('home-address group: home stamps only the sleeping first main, but the awake second receives it', async t => {
  const h = await prepared(t);
  const before = fs.readFileSync(h.recordFile, 'utf8');
  const result = await h.home.call('POST', '/api/group/chat', { message: '@Mouse A stamped-only-first' });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.mentions, ['companion-a']);
  await until(() => h.prompts.some(row => row.text.includes('stamped-only-first')), 'stamped call reaches a runtime');
  assert.deepEqual(h.prompts.filter(row => row.text.includes('stamped-only-first')).map(row => row.id), ['a2']);
  assert.equal(h.manager.runtime('a1').proc, null);
  assert.equal(fs.readFileSync(h.recordFile, 'utf8'), before);
  await h.reply('a2');
});

test('home-address group: legacy unstamped text mention reaches the awake main over the real home stream', async t => {
  const h = await prepared(t);
  const before = fs.readFileSync(h.recordFile, 'utf8');
  h.home.ctx.hub.postRecord({ role: 'user', sender: 'human', content: '@Mouse A legacy-text-mention' });
  await until(() => h.prompts.some(row => row.text.includes('legacy-text-mention')), 'legacy text reaches a runtime');
  assert.deepEqual(h.prompts.filter(row => row.text.includes('legacy-text-mention')).map(row => row.id), ['a2']);
  assert.equal(fs.readFileSync(h.recordFile, 'utf8'), before);
  await h.reply('a2');
});

test('home-address group: expanding A candidates never delivers its call to earlier-listed companion B', async t => {
  const roster = companionRoster({ twoMice: true });
  roster.agents = [...roster.agents.filter(row => row.workspace === 'B'), ...roster.agents.filter(row => row.workspace === 'A')];
  const h = await rig(t, { roster });
  for (const id of ['b1', 'b2', 'a1', 'a2']) assert.equal((await h.warm(id)).status, 200);
  const before = fs.readFileSync(h.recordFile, 'utf8');
  const result = await h.home.call('POST', '/api/group/chat', { message: '@Mouse A scoped-A-only' });
  assert.equal(result.status, 200);
  await until(() => h.prompts.some(row => row.text.includes('scoped-A-only')), 'scoped call reaches a runtime');
  assert.deepEqual(h.prompts.filter(row => row.text.includes('scoped-A-only')).map(row => row.id), ['a2']);
  assert.equal(fs.readFileSync(h.recordFile, 'utf8'), before);
  await h.reply('a2');
});
