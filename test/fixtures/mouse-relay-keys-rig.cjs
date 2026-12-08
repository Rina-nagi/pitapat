'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { boot } = require('../routes-helpers.cjs');
const { temporaryRoot } = require('../server-cli-fixture.cjs');
const { normalizeAgent } = require('../../src/config');
const DmAttachments = require('../../src/lib/dm-attachments');

async function keysRig(t) {
  const { root } = temporaryRoot(t), mouse = 'relay-key-mouse';
  const workspaces = [
    { id: 'relay-key-space', displayName: '接力门', workDir: root, homeIdentity: { id: mouse, aliases: [] } },
    { id: 'other-key-space', displayName: '另一只', workDir: root, homeIdentity: { id: 'other-key-mouse', aliases: [] } },
  ];
  const raw = [
    { id: 'key-home', workspace: 'relay-key-space' },
    { id: 'key-side', workspace: 'relay-key-space', side: { parent: 'key-home', branch: 'key-branch', parentThread: 'key-thread', collected: false } },
    { id: 'key-other', workspace: 'other-key-space' },
  ].map(row => ({ ...row, displayName: row.id, transport: 'local', runner: 'exec', workDir: root,
    exec: { command: process.execPath, args: ['--version'] } }));
  const h = await boot(t, raw.map(row => normalizeAgent(row, workspaces)), {}, { agents: raw, workspaces });
  const issue = async name => {
    const response = await h.call('POST', '/api/device-keys', { name, issueId: randomUUID() });
    assert.equal(response.status, 200);
    return response.body;
  };
  const push = async (device, entries, key) => {
    const response = await h.call('POST', '/api/group/roster', { device, entries }, { token: key });
    assert.equal(response.status, 200);
    return response.body;
  };
  const keys = { body: await issue('接力身体B'), remote: await issue('接力身体C'), foreign: await issue('不属于这只鼠') };
  for (const [kind, device] of [['body', 'relay-body'], ['remote', 'relay-remote'], ['foreign', 'relay-foreign']]) {
    await push(device, [], keys[kind].key);
    if (kind !== 'foreign') assert.equal((await h.call('POST', '/api/mouse-bodies', { mouse, device })).status, 200);
  }
  const entry = id => ({ id, name: id, mouse, kind: 'main', thread: null, collected: false });
  assert.deepEqual((await push('relay-body', [entry('key-body')], keys.body.key)).accepted, ['key-body']);
  assert.deepEqual((await push('relay-remote', [entry('key-remote')], keys.remote.key)).accepted, ['key-remote']);
  assert.equal((await h.call('POST', '/api/mouse-bodies', { mouse: 'other-key-mouse', device: 'relay-foreign' })).status, 200);
  assert.deepEqual((await push('relay-foreign', [{ ...entry('other-key-remote'), mouse: 'other-key-mouse' }], keys.foreign.key)).accepted,
    ['other-key-remote']);
  assert.equal((await h.call('PATCH', '/api/mouse-bodies/other-key-mouse/relay', { enabled: true })).status, 200);
  const endpoint = `/api/mouse-bodies/${mouse}/relay`;
  assert.equal((await h.call('PATCH', endpoint, { enabled: true })).status, 200);
  const files = new Map();
  for (const id of ['key-home', 'key-side', 'key-other', 'key-body', 'key-remote']) {
    const directory = id === 'key-body' || id === 'key-remote' ? DmAttachments.homeDirectory(h.dir) : root;
    fs.mkdirSync(directory, { recursive: true });
    const saved = new DmAttachments(directory, id).save([{ name: 'proof.txt', type: 'text/plain',
      data: Buffer.from(`attachment-${id}`).toString('base64') }]);
    files.set(id, saved.records[0].path);
    h.ctx.store.msg.insert.run(`dm-${id}`, 'user', `history-${id}`, '2026-12-04T12:00:00.000Z',
      JSON.stringify({ dm: true, dmId: `pair-${id}`, attachments: saved.records }));
  }
  const read = (id, kind, key = keys.body.key) => kind === 'attachment'
    ? fetch(`${h.base}/api/agent/${id}/attachment?${new URLSearchParams({ path: files.get(id) || files.get('key-home') })}`,
      { headers: { Authorization: `Bearer ${key}` } })
    : h.call(kind === 'matches' ? 'POST' : 'GET', `/api/agent/${id}/history${kind === 'matches' ? '/matches' : ''}`,
      kind === 'matches' ? [`dmId:pair-${id}`] : undefined, { token: key });
  const allowed = async (id, kind, key) => {
    const response = await read(id, kind, key);
    assert.equal(response.status, 200);
    if (kind === 'attachment') assert.equal(await response.text(), `attachment-${id}`);
    else if (kind === 'matches') assert.deepEqual(response.body, [true]);
    else assert.ok(response.body.messages.some(row => row.content === `history-${id}`));
  };
  const denied = async (id, key = keys.body.key) => {
    for (const kind of ['history', 'matches', 'attachment']) assert.equal((await read(id, kind, key)).status, 403, `${id}: ${kind}`);
  };
  return { ...h, mouse, endpoint, keys, entry, push, read, allowed, denied };
}

module.exports = { keysRig };
