'use strict';

const { test, assert, fs, rig, until } = require('./fixtures/companion-several-rig.cjs');

test('legacy companion group mentions still choose only the active main', async t => {
  const h = await rig(t, { legacy: true });
  await h.complete('b', 'legacy-group-select-B');
  const result = await h.call('POST', '/api/group/chat', { message: '@Companion legacy-group-message' });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.mentions, ['b']);
  await until(() => h.prompts.some(row => row.text.includes('legacy-group-message')), 'legacy group produces a prompt');
  assert.deepEqual(h.prompts.filter(row => row.text.includes('legacy-group-message')).map(row => row.id), ['b']);
  assert.equal(h.manager.runtime('a').proc, null);
  await h.reply('b');
});

test('several 19: a locked workspace refuses companion enablement without changing its roster or routing memory', async t => {
  const h = await rig(t, {
    record: { workspaces: { A: 'a1', B: 'b2' } },
    roster: {
      workspaces: [
        { id: 'A', displayName: 'A', companion: true },
        { id: 'B', displayName: 'B', companion: true },
        { id: 'C', displayName: 'C', companion: false,
          mouse: { displayName: 'Locked C', runner: 'pi', permissions: 'never', localMcp: false,
            pi: { provider: 'fixture', model: 'fixture', extensions: [], args: [] } } },
      ],
      agents: [{ id: 'a1', workspace: 'A' }, { id: 'a2', workspace: 'A' },
        { id: 'b1', workspace: 'B' }, { id: 'b2', workspace: 'B' }],
    },
  });
  assert.equal((await h.call('POST', '/api/workspaces/C/windows', {})).status, 201);
  const initialRecord = fs.readFileSync(h.recordFile, 'utf8');
  await h.complete('a2', 'locked-C-record-control');
  assert.notEqual(fs.readFileSync(h.recordFile, 'utf8'), initialRecord);
  const initialRoster = fs.readFileSync(h.agentsFile, 'utf8');
  assert.equal((await h.call('PATCH', '/api/workspaces/C', { companion: false, displayName: 'Locked C control' })).status, 200);
  assert.notEqual(fs.readFileSync(h.agentsFile, 'utf8'), initialRoster);
  const before = (await h.listed()).C;
  assert.equal(before.displayName, 'Locked C control');
  assert.equal(before.companion, false);
  const roster = fs.readFileSync(h.agentsFile, 'utf8'), record = fs.readFileSync(h.recordFile, 'utf8');
  const result = await h.call('PATCH', '/api/workspaces/C', { companion: true,
    displayName: 'Must-not-change', conversationRelay: { enabled: true } });
  assert.equal(result.status, 409);
  assert.equal(result.body.error, '这个工作区已锁定，只能开一扇主窗，不能开启陪伴。');
  assert.deepEqual((await h.listed()).C, before);
  assert.equal(fs.readFileSync(h.agentsFile, 'utf8'), roster);
  assert.equal(fs.readFileSync(h.recordFile, 'utf8'), record);
  assert.equal((await h.call('POST', '/api/workspaces/C/windows', {})).status, 409);
});

test('several 20: a workspace with a home identity enables companion and opens a second addressed main', async t => {
  const identity = { id: 'companion-c', aliases: ['C'] };
  const h = await rig(t, {
    record: { workspaces: { A: 'a1', B: 'b2' } },
    roster: {
      workspaces: [
        { id: 'A', displayName: 'A', companion: true },
        { id: 'B', displayName: 'B', companion: true },
        { id: 'C', displayName: 'C', companion: false, homeIdentity: identity },
      ],
      agents: [{ id: 'a1', workspace: 'A' }, { id: 'a2', workspace: 'A' },
        { id: 'b1', workspace: 'B' }, { id: 'b2', workspace: 'B' },
        { id: 'c1', workspace: 'C', homeIdentity: identity }],
    },
  });
  const initialRecord = fs.readFileSync(h.recordFile, 'utf8');
  await h.complete('a2', 'home-C-record-control');
  assert.notEqual(fs.readFileSync(h.recordFile, 'utf8'), initialRecord);
  const initialRoster = fs.readFileSync(h.agentsFile, 'utf8');
  assert.equal((await h.call('PATCH', '/api/workspaces/C', { companion: false, displayName: 'Home C control' })).status, 200);
  assert.notEqual(fs.readFileSync(h.agentsFile, 'utf8'), initialRoster);
  const before = (await h.listed()).C;
  assert.equal(before.displayName, 'Home C control');
  assert.equal(before.companion, false);
  const record = fs.readFileSync(h.recordFile, 'utf8');
  const result = await h.call('PATCH', '/api/workspaces/C', { companion: true,
    conversationRelay: { enabled: true } });
  assert.equal(result.status, 200);
  assert.equal((await h.listed()).C.companion, true);
  assert.equal(fs.readFileSync(h.recordFile, 'utf8'), record);
  const made = await h.call('POST', '/api/workspaces/C/windows', {
    displayName: 'C-second', runner: 'pi', pi: { provider: 'fixture', model: 'fixture' },
  });
  assert.equal(made.status, 201);
  const stored = h.stored();
  assert.deepEqual(stored.agents.find(row => row.id === 'c1').homeIdentity, identity);
  const second = stored.agents.find(row => row.id === made.body.id);
  assert.notEqual(second.homeIdentity.id, identity.id);
  assert.deepEqual(second.homeIdentity.aliases, []);
});
