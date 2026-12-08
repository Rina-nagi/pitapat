'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, writeConfig } = require('./server-cli-fixture.cjs');
const { rig, companionRoster, until } = require('./fixtures/companion-home-address-rig.cjs');

const onlyAddresses = h => h.stored().agents.map(row => ({ id: row.id, homeIdentity: row.homeIdentity }));

test('home-address baseline: non-companion single-main address, home roster and delivery remain unchanged', async t => {
  const roster = companionRoster();
  roster.workspaces[0].companion = false;
  roster.agents = roster.agents.slice(0, 1);
  const h = await rig(t, { roster });
  assert.deepEqual(onlyAddresses(h), [{ id: 'a1', homeIdentity: { id: 'companion-a', aliases: [] } }]);
  const pushed = await h.home.call('GET', '/api/roster?group=app');
  assert.deepEqual(pushed.body.roster.map(({ id, mouse, name, kind }) => ({ id, mouse, name, kind })),
    [{ id: 'companion-a', mouse: 'companion-a', name: 'A main 1', kind: 'main' }]);
  assert.equal((await h.home.call('POST', '/api/group/chat', { message: '@Mouse A baseline-group' })).status, 200);
  await until(() => h.prompts.some(row => row.text.includes('baseline-group')), 'baseline group reaches its main');
  assert.deepEqual(h.prompts.filter(row => row.text.includes('baseline-group')).map(row => row.id), ['a1']);
  await h.reply('a1');
  assert.equal((await h.home.call('POST', '/api/agent/companion-a/chat', { message: 'baseline-dm' })).status, 200);
  await h.poll();
  await until(() => h.prompts.some(row => row.text.includes('baseline-dm')), 'baseline private message reaches its main');
  assert.deepEqual(h.prompts.filter(row => row.text.includes('baseline-dm')).map(row => row.id), ['a1']);
  await h.reply('a1');
  console.log('non-companion observation: address=companion-a; pushed=companion-a/main; group=a1; dm=a1');
});

test('home-address live: two opened mains route group and private mail to the second; addresses survive a real member restart', async t => {
  let persisted, addresses;
  await t.test('open and deliver through both authenticated backends', async turn => {
    const h = await rig(turn);
    const workspace = (await h.workspace()).body.workspace;
    assert.equal((await h.member.call('PATCH', `/api/workspaces/${workspace.id}`, {
      companion: true, conversationRelay: { enabled: false },
    })).status, 200);
    const first = await h.open(workspace.id, 'Live first'), second = await h.open(workspace.id, 'Live second');
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    for (const id of [first.body.id, second.body.id]) assert.equal((await h.warm(id)).status, 200);
    assert.equal((await h.home.call('POST', '/api/group/chat', { message: '@Moon live-home-group' })).status, 200);
    await until(() => h.prompts.some(row => row.text.includes('live-home-group')), 'live group arrives');
    assert.deepEqual(h.prompts.filter(row => row.text.includes('live-home-group')).map(row => row.id), [second.body.id]);
    await h.reply(second.body.id);
    assert.equal((await h.home.call('POST', `/api/agent/${workspace.homeIdentity.id}/chat`, { message: 'live-home-private' })).status, 200);
    await h.poll();
    await until(() => h.prompts.some(row => row.text.includes('live-home-private')), 'live private mail arrives');
    assert.deepEqual(h.prompts.filter(row => row.text.includes('live-home-private')).map(row => row.id), [second.body.id]);
    await h.reply(second.body.id);
    addresses = onlyAddresses(h);
    persisted = { directory: h.member.dir, home: path.join(h.root, 'home') };
    writeConfig(persisted.directory, h.member.ctx.config);
  });
  await t.test('restart the CLI in the same directory after the prior backends stopped', async turn => {
    const server = await startServer(turn, persisted.home, persisted.directory);
    const token = JSON.parse(fs.readFileSync(server.runtime.tokenFile, 'utf8')).token;
    const response = await fetch(`http://127.0.0.1:${server.runtime.port}/api/roster`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).roster.map(row => row.id), addresses.map(row => row.homeIdentity.id));
    const saved = JSON.parse(fs.readFileSync(path.join(persisted.directory, 'agents.json'), 'utf8'));
    assert.deepEqual(saved.agents.map(row => ({ id: row.id, homeIdentity: row.homeIdentity })), addresses);
  });
});
