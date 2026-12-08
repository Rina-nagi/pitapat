'use strict';

const { test, assert, fs, rig, until } = require('./fixtures/companion-several-rig.cjs');

test('several 10: enabling C immediately exposes active main and relay and admits another main', async t => {
  const h = await rig(t);
  const before = await h.listed();
  assert.equal(before.C.companion, false);
  const denied = await h.call('POST', '/api/workspaces/C/windows', { displayName: 'C-before', runner: 'pi', pi: { provider: 'fixture', model: 'fixture' } });
  assert.equal(denied.status, 409);
  assert.equal((await h.call('PATCH', '/api/workspaces/C', { companion: true })).status, 200);
  const rows = await h.listed();
  assert.equal(rows.C.activeMain, 'c1');
  assert.deepEqual(rows.C.conversationRelay, { enabled: true, content: 'messages' });
  const second = await h.call('POST', '/api/workspaces/C/windows', { displayName: 'C-second', runner: 'pi', pi: { provider: 'fixture', model: 'fixture' } });
  assert.equal(second.status, 201);
  assert.equal(h.stored().workspaces.find(row => row.id === 'C').companion, true);
  assert.equal(h.stored().agents.find(row => row.id === second.body.id).workspace, 'C');
});

test('several 11: disabling A with two mains returns the exact 409 and leaves all state untouched', async t => {
  const h = await rig(t);
  await h.complete('a2', 'A-selected');
  await h.complete('b2', 'B-selected');
  const roster = fs.readFileSync(h.agentsFile, 'utf8');
  const record = fs.readFileSync(h.recordFile, 'utf8');
  const a2 = h.manager.runtime('a2').proc, b2 = h.manager.runtime('b2').proc;
  const result = await h.call('PATCH', '/api/workspaces/A', { companion: false, displayName: 'Must-not-change' });
  assert.equal(result.status, 409);
  assert.equal(result.body.error, '这个工作区开着 2 扇主窗，先关到只剩一扇再关陪伴。');
  assert.equal(fs.readFileSync(h.agentsFile, 'utf8'), roster);
  assert.equal(fs.readFileSync(h.recordFile, 'utf8'), record);
  assert.equal(h.manager.runtime('a2').proc, a2);
  assert.equal(h.manager.runtime('b2').proc, b2);
  const rows = await h.listed();
  assert.equal(rows.A.companion, true);
  assert.equal(rows.A.activeMain, 'a2');
  assert.equal(rows.A.displayName, 'A');
});

test('several 12: disabling a single-main A clears only A and retains its unused relay settings', async t => {
  const relayA = { enabled: false, content: 'messages_and_tools' };
  const h = await rig(t, {
    record: { workspaces: { A: 'a1', B: 'b2' } },
    roster: {
      workspaces: [
        { id: 'A', displayName: 'A', companion: true, conversationRelay: relayA },
        { id: 'B', displayName: 'B', companion: true, homeIdentity: { id: 'companion-b', aliases: ['B'] } },
        { id: 'C', displayName: 'C', companion: false },
      ],
      agents: [{ id: 'a1', workspace: 'A', compactKind: 'companion' },
        { id: 'b1', workspace: 'B' }, { id: 'b2', workspace: 'B' }, { id: 'c1', workspace: 'C' }],
    },
  });
  const before = await h.listed();
  assert.equal(before.A.activeMain, 'a1');
  assert.deepEqual(before.A.conversationRelay, relayA);
  h.receive('b1', 'B-remembers-bot', 1);
  await until(() => h.prompts.some(row => row.id === 'b2' && row.text === 'B-remembers-bot'), 'active B2 receives B1 bot');
  await h.reply('b2', 'B-source-control');
  await until(() => h.sent.some(row => row.text === 'B-source-control'), 'B source control');
  assert.equal(h.sent.find(row => row.text === 'B-source-control').id, 'b1');
  h.receive('a1', 'A-remembers-bot', 2);
  await until(() => h.prompts.some(row => row.id === 'a1' && row.text === 'A-remembers-bot'), 'A receives');
  await h.reply('a1', 'A-source-control');
  assert.equal((await h.call('PATCH', '/api/workspaces/A', { companion: false })).status, 200);
  const rows = await h.listed();
  assert.equal(rows.A.companion, false);
  assert.equal(Object.hasOwn(rows.A, 'activeMain'), false);
  assert.equal(Object.hasOwn(rows.A, 'conversationRelay'), false);
  assert.equal(rows.B.activeMain, 'b2');
  assert.deepEqual(JSON.parse(fs.readFileSync(h.recordFile, 'utf8')), { workspaces: { B: 'b2' } });
  assert.deepEqual(h.stored().workspaces.find(row => row.id === 'A').conversationRelay, relayA);
  const denied = await h.call('POST', '/api/workspaces/A/windows', { displayName: 'Denied', runner: 'pi', pi: { provider: 'fixture', model: 'fixture' } });
  assert.equal(denied.status, 409);
  await h.complete('b2', 'B-after-A-closes');
  await until(() => h.sent.some(row => row.text === 'b2-answer'), 'B keeps its own remembered bot');
  assert.equal(h.sent.find(row => row.text === 'b2-answer').id, 'b1');
  assert.equal((await h.call('PATCH', '/api/workspaces/A', { companion: true })).status, 200);
  assert.deepEqual((await h.listed()).A.conversationRelay, relayA);
});
