'use strict';

// test/thread-reads-visibility.test.js — the gate's regression for the new
// reads, one pry per kind: a device key must never pull a
// private thread through paging, by-name or counts; a scoped token sees only
// its own; and the read layer called WITHOUT a visibility verdict answers as
// if no private thread existed at all.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { build } = require('../src/server');
const { normalizeAgent } = require('../src/config');
const { visibilityScope } = require('../src/lib/thread-visibility');
const { createThreadReads } = require('../src/lib/thread-reads');
const { isCancelClose } = require('../src/lib/order-state-machine');

// Same boot shape as thread-visibility.test.js: two workspaces with home
// identities, one member-device key issued through the real endpoint.
async function bootGeneric(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-reads-visibility-'));
  const tokenFile = path.join(root, 'auth.json');
  const token = 'reads-visibility-server-token';
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  const workspaces = [
    { id: 'desk-a', displayName: 'A', workDir: path.join(root, 'a'), homeIdentity: { id: 'mouse-a', aliases: [] } },
    { id: 'desk-b', displayName: 'B', workDir: path.join(root, 'b'), homeIdentity: { id: 'mouse-b', aliases: [] } },
  ];
  for (const workspace of workspaces) fs.mkdirSync(workspace.workDir, { recursive: true });
  const raw = [
    { id: 'main-a', workspace: 'desk-a', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'side-a', workspace: 'desk-a', topic: 'side', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'main-b', workspace: 'desk-b', transport: 'terminal', terminal: { adapter: 'none' } },
  ];
  let ctx;
  let serverHandle;
  t.after(async () => {
    if (ctx) {
      ctx.meetings.detach(); ctx.projectDocuments.detach(); ctx.hub.detach(); ctx.dispatcher.detach();
      ctx.lifetick.stop(); ctx.manager.destroyAll(); ctx.logbook.close(); await ctx.store.close();
    }
    if (serverHandle) {
      serverHandle.closeAllConnections?.();
      if (serverHandle.listening) await new Promise((resolve) => serverHandle.close(resolve));
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const config = {
    host: '127.0.0.1', port: 0, tokenFile, workspaces,
    crewMcp: { url: 'unused-in-test', tokenFile },
    dbPath: path.join(root, 'test.db'), archivePath: path.join(root, 'archive.jsonl'),
    projectsDir: path.join(root, 'projects'), projectDiscoveryFile: path.join(root, 'project-discovery.json'),
    projects: [{ id: 'visibility', name: 'Visibility', prefix: 'VIS' }],
    claudeAccountsDir: path.join(root, 'accounts'),
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
  };
  ctx = build({ config, agents: raw.map((agent) => normalizeAgent(agent, workspaces)), roster: raw });
  serverHandle = http.createServer(ctx.app);
  await new Promise((resolve) => serverHandle.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${serverHandle.address().port}`;
  const call = async (method, route, auth, body) => {
    const response = await fetch(base + route, {
      method,
      headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  return {
    ctx, token, call, base,
    mainA: ctx.scopedTokens.create('main-a'),
    sideA: ctx.scopedTokens.create('side-a'),
    mainB: ctx.scopedTokens.create('main-b'),
  };
}

async function seed(t) {
  const h = await bootGeneric(t);
  assert.equal((await h.call('POST', '/api/threads', h.mainA, {
    name: 'private-a', owner: 'main-a', space: 'private', goal: 'g', next: 'n',
  })).status, 200);
  assert.equal((await h.call('POST', '/api/threads', h.mainB, {
    name: 'private-b', owner: 'main-b', space: 'private', goal: 'g', next: 'n',
  })).status, 200);
  assert.equal((await h.call('POST', '/api/threads', h.token, {
    name: 'public-a', owner: 'mouse-a', project: 'visibility',
  })).status, 200);
  const deviceKey = await h.call('POST', '/api/device-keys', h.token, { name: 'member', issueId: randomUUID() });
  assert.equal(deviceKey.status, 200, JSON.stringify(deviceKey.body));
  return { ...h, device: deviceKey.body.key };
}

test('a device key pulls no private thread through paging, by-name, or counts', async (t) => {
  const { call, device } = await seed(t);
  const paged = await call('GET', '/api/threads?limit=10&space=private', device);
  assert.equal(paged.status, 200);
  assert.deepEqual(paged.body.threads, [], 'device key paged read: no private rows');
  const pagedAll = await call('GET', '/api/threads?limit=50&space=all', device);
  assert.deepEqual(pagedAll.body.threads.map((r) => r.name), ['public-a'], 'device key space=all: only public');
  const byName = await call('GET', '/api/threads?space=private&thread=private-a', device);
  assert.deepEqual(byName.body.threads, [], 'device key by-name: naming a private thread answers nothing');
  const counts = await call('GET', '/api/threads?counts=project&space=all', device);
  assert.equal(counts.status, 200);
  const total = counts.body.counts.reduce((n, c) => n + c.lines, 0);
  assert.equal(total, 1, 'device key counts: the two private threads never enter the count');
});

test('a scoped token pages only its own private threads', async (t) => {
  const { call, mainA, mainB } = await seed(t);
  for (const [auth, own, foreign] of [[mainA, 'private-a', 'private-b'], [mainB, 'private-b', 'private-a']]) {
    const paged = await call('GET', '/api/threads?limit=10&space=private', auth);
    assert.deepEqual(paged.body.threads.map((r) => r.name), [own]);
    const byName = await call('GET', `/api/threads?space=private&thread=${own}&thread=${foreign}`, auth);
    assert.deepEqual(byName.body.threads.map((r) => r.name), [own], 'by-name drops the other mouse even when named');
  }
  // server token sees everything through all three reads
  const serverCounts = await call('GET', '/api/threads?counts=project&space=all', (await seed(t)).token);
  assert.ok(serverCounts.status === 200);
});

test('a list cursor cannot cross visibility verdicts or scoped owners', async (t) => {
  const { ctx, call, token, device, mainA, mainB } = await seed(t);
  for (const owner of ['mouse-a', 'mouse-b']) {
    for (let i = 0; i < 3; i += 1) {
      ctx.store.thread.create.run(`private-${owner}-${i}`, owner, 'idea', 'private', '', '', '', null, '', '', null, '');
    }
  }
  const publicPage = await call('GET', '/api/threads?limit=1&space=all', token);
  assert.ok(publicPage.body.nextCursor);
  const deviceReuse = await call('GET', `/api/threads?space=all&cursor=${publicPage.body.nextCursor}`, device);
  assert.equal(deviceReuse.status, 400);
  assert.deepEqual(deviceReuse.body, { code: 'invalid_cursor' });
  const own = await call('GET', '/api/threads?limit=1&space=private', mainA);
  assert.ok(own.body.nextCursor);
  const next = `/api/threads?space=private&cursor=${own.body.nextCursor}`;
  assert.equal((await call('GET', next, mainA)).status, 200);
  const foreign = await call('GET', next, mainB);
  assert.equal(foreign.status, 400);
  assert.deepEqual(foreign.body, { code: 'invalid_cursor' });
});

test('the read layer without a visibility verdict answers no private threads at all', async (t) => {
  const { ctx, mainA, call } = await seed(t);
  assert.equal((await call('POST', '/api/threads', mainA, {
    name: 'private-direct', owner: 'main-a', space: 'private', goal: 'g', next: 'n',
  })).status, 200);
  const reads = createThreadReads({ store: ctx.store, isCancelClose, askFlow: ctx.askFlow });
  // no visibility argument at all: the structural default is "none"
  const paged = reads.listThreadsPage({ space: 'private', limit: '50' });
  assert.deepEqual(paged.threads, [], 'paged read without visibility: empty');
  const byName = reads.threadsByName({ names: ['private-direct', 'public-a'], space: 'all' });
  assert.deepEqual(byName.threads.map((r) => r.name), ['public-a'], 'by-name without visibility: private dropped');
  const counts = reads.threadCounts({ space: 'all' });
  assert.equal(counts.reduce((n, c) => n + c.lines, 0), 1, 'counts without visibility: privates absent');
  // and the missing-owner scoped verdict is the same answer
  const scopedNoActor = visibilityScope(
    { mousecrewAuth: { kind: 'scoped', agent: 'nobody' }, mousecrewAgent: 'nobody' },
    ctx.manager,
  );
  assert.deepEqual(reads.listThreadsPage({ space: 'private', limit: '50', visibility: scopedNoActor }).threads, []);
});
