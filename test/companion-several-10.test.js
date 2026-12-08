'use strict';

const { test, assert, rig, until } = require('./fixtures/companion-several-rig.cjs');

test('several 23: a unique B mention wakes recorded B2 before either B main has spoken', async t => {
  const h = await rig(t, { record: { workspaces: { B: 'b2' } } });
  assert.equal((await h.listed()).B.activeMain, 'b2');
  const response = await h.call('POST', '/api/group/chat', { message: '@B recorded-B-without-speech' });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.mentions, ['b2']);
  await until(() => h.prompts.some(row => row.text.includes('recorded-B-without-speech')), 'the unique B mention reaches a real Pi prompt');
  assert.deepEqual(h.prompts.filter(row => row.text.includes('recorded-B-without-speech')).map(row => row.id), ['b2']);
  await h.reply('b2');
});

test('several 24: two companions sharing a name choose the latest speaker instead of the first workspace awake main', async t => {
  const h = await rig(t, {
    record: { workspaces: { A: 'a2', B: 'b2' } },
    roster: {
      workspaces: [{ id: 'A', displayName: 'Together', companion: true }, { id: 'B', displayName: 'Together', companion: true }],
      agents: [{ id: 'a1', workspace: 'A' }, { id: 'a2', workspace: 'A' },
        { id: 'b1', workspace: 'B' }, { id: 'b2', workspace: 'B' }],
    },
  });
  await h.complete('a2', 'A-awake-earlier');
  await h.complete('b1', 'B-spoke-most-recently');
  const rows = await h.listed();
  assert.equal(rows.A.activeMain, 'a2');
  assert.equal(rows.B.activeMain, 'b1');
  const response = await h.call('POST', '/api/group/chat', { message: '@Together shared-name-latest-speaker' });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.mentions, ['b1']);
  await until(() => h.prompts.some(row => row.text.includes('shared-name-latest-speaker')), 'the ambiguous mention reaches a real Pi prompt');
  assert.deepEqual(h.prompts.filter(row => row.text.includes('shared-name-latest-speaker')).map(row => row.id), ['b1']);
  await h.reply('b1');
});

test('several 25: a foreign window sharing companion A name cannot steal its workspace mention', async t => {
  await t.test('a true companion keeps the scoped active-main delivery', async t => {
    const h = await rig(t, {
      roster: {
        workspaces: [{ id: 'A', displayName: 'A', companion: true }, { id: 'B', displayName: 'B', companion: false }],
        agents: [{ id: 'b1', workspace: 'B', displayName: 'A' }, { id: 'a1', workspace: 'A' }],
      },
    });
    assert.equal((await h.listed()).A.activeMain, 'a1');
    const response = await h.call('POST', '/api/group/chat', { message: '@A foreign-window-collision' });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.mentions, ['a1']);
    await until(() => h.prompts.some(row => row.text.includes('foreign-window-collision')), 'the workspace mention reaches a real Pi prompt');
    assert.deepEqual(h.prompts.filter(row => row.text.includes('foreign-window-collision')).map(row => row.id), ['a1']);
    await h.reply('a1');
  });
  await t.test('a stored string false keeps the original full-candidate delivery', async t => {
    const h = await rig(t, {
      roster: {
        workspaces: [{ id: 'A', displayName: 'A', companion: 'false' }, { id: 'B', displayName: 'B', companion: false }],
        agents: [{ id: 'b1', workspace: 'B', displayName: 'A' }, { id: 'a1', workspace: 'A' }],
      },
    });
    assert.equal(h.stored().workspaces.find(row => row.id === 'A').companion, 'false');
    assert.equal((await h.listed()).A.companion, false);
    const response = await h.call('POST', '/api/group/chat', { message: '@A stored-string-false' });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.mentions, ['b1']);
    await until(() => h.prompts.some(row => row.text.includes('stored-string-false')), 'the disabled workspace mention keeps its original recipient');
    assert.deepEqual(h.prompts.filter(row => row.text.includes('stored-string-false')).map(row => row.id), ['b1']);
    await h.reply('b1');
  });
});
