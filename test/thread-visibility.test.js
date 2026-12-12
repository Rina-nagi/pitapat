'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { build } = require('../src/server');
const { normalizeAgent } = require('../src/config');
const { threadActor } = require('../src/lib/identity');
const {
  askListAccess, requestThreadActor, threadAccess, threadListAccess, visibleThreadRows,
} = require('../src/lib/thread-visibility');

const windows = new Map([
  ['main-a', { id: 'main-a', workspace: 'desk-a', workspaceIdentity: { id: 'mouse-a' } }],
  ['side-a', { id: 'side-a', workspace: 'desk-a', workspaceIdentity: { id: 'mouse-a' } }],
  ['main-b', { id: 'main-b', workspace: 'desk-b', workspaceIdentity: { id: 'mouse-b' } }],
  ['main-c', { id: 'main-c', workspace: 'mouse-a' }],
  ['mouse-b', { id: 'mouse-b', workspace: null }],
]);
const manager = { get: (id) => windows.get(id) };
const scoped = (signed, origin) => ({
  mousecrewAuth: { kind: 'scoped', agent: signed }, mousecrewAgent: signed,
  ...(origin ? { mousecrewOriginatingAgent: origin } : {}),
});
const server = { mousecrewAuth: { kind: 'server' } };
const privateA = { name: 'p', space: 'private', owner: 'mouse-a' };
const publicA = { name: 'q', space: 'public', owner: 'mouse-a' };

// 界面、手机页手上有上一份就先回（lib/home-read-cache），所以「最后写到家里的那一发」
// 和「真的写到家里了吗」都要跳过那些 GET。
const lastUpstreamWrite = (upstream) => upstream.requests.filter(request => request.method !== 'GET').at(-1);

function privateWriteCases(name, owner = 'main-b') {
  const route = `/api/threads/${name}`;
  return [
    ['PATCH next', 'PATCH', route, { field: 'next', value: 'stolen' }],
    ['PATCH owner', 'PATCH', route, { field: 'owner', value: owner }],
    ['PATCH space', 'PATCH', route, { field: 'space', value: 'public' }],
    ['plan', 'POST', `${route}/plan`, { items: ['stolen'] }],
    ['uncheck', 'POST', `${route}/plan/1/uncheck`, {}],
    ['log', 'POST', `${route}/log`, { what: 'stolen', no_plan_change: true }],
    ['finish', 'POST', `${route}/finish`, { snapshot: 'stolen' }],
    ['archive', 'POST', `${route}/archive`, { why: 'stolen' }],
    ['asks', 'POST', `${route}/asks`, { text: 'stolen' }],
    ['start', 'POST', `${route}/start`, {}],
    ['tick', 'POST', `${route}/tick`, {}],
    ['close', 'POST', `${route}/close`, {}],
  ];
}

test('thread actor is the workspace mouse for main, side, and delegated requests', () => {
  assert.equal(threadActor(manager, 'main-a'), 'mouse-a');
  assert.equal(threadActor(manager, 'side-a'), 'mouse-a');
  assert.equal(requestThreadActor(scoped('side-a'), manager), 'mouse-a');
  assert.equal(requestThreadActor(scoped('mouse-a', 'side-a'), manager), 'mouse-a');
  assert.equal(requestThreadActor(scoped('mouse-b', 'side-a'), manager), null);
  assert.equal(requestThreadActor(scoped('main-c'), manager), 'mouse-a');
  assert.equal(requestThreadActor(scoped('main-c'), manager, { homeOnly: true }), null);
  assert.equal(requestThreadActor(scoped('mouse-b'), manager, { homeOnly: true }), null);
});

test('private reads hide from other mice while human reads remain visible', () => {
  assert.equal(threadAccess(scoped('main-a'), manager, privateA), 'allow');
  assert.equal(threadAccess(scoped('side-a'), manager, privateA), 'allow');
  assert.equal(threadAccess(scoped('main-b'), manager, privateA), 'hide');
  assert.equal(threadAccess(server, manager, privateA), 'allow');
});

test('private writes belong to the owner mouse and space changes belong to the owner on either space', () => {
  assert.equal(threadAccess(scoped('side-a'), manager, privateA, { write: true }), 'allow');
  assert.equal(threadAccess(scoped('main-b'), manager, privateA, { write: true }), 'hide');
  assert.equal(threadAccess(scoped('main-b'), manager, privateA, { write: true, changeSpace: true }), 'hide');
  assert.equal(threadAccess(server, manager, privateA, { write: true }), 'forbid');
  assert.equal(threadAccess(scoped('main-a'), manager, publicA, { write: true, changeSpace: true }), 'allow');
  assert.equal(threadAccess(scoped('main-b'), manager, publicA, { write: true, changeSpace: true }), 'forbid');
  assert.equal(threadAccess(server, manager, publicA, { write: true, changeSpace: true }), 'forbid');
});

test('scoped list all is forbidden and private rows are filtered by workspace mouse', () => {
  assert.equal(threadListAccess(scoped('main-a'), manager, 'all').access, 'forbid');
  assert.equal(threadListAccess(scoped('main-a'), manager, ['all']).access, 'forbid');
  assert.equal(threadListAccess(scoped('main-a'), manager, '工作').access, 'allow');
  assert.equal(threadListAccess(server, manager, 'all').access, 'allow');
  assert.equal(askListAccess(scoped('main-a'), undefined), 'allow');
  assert.equal(askListAccess(scoped('main-a'), 'public'), 'allow');
  assert.equal(askListAccess(scoped('main-a'), 'all'), 'forbid');
  assert.equal(askListAccess(scoped('main-a'), ['all']), 'forbid');
  assert.equal(askListAccess(scoped('main-a'), 'private'), 'empty');
  assert.equal(askListAccess(server, 'all'), 'allow');
  assert.deepEqual(
    visibleThreadRows(scoped('side-a'), manager, [publicA, privateA, { ...privateA, name: 'b', owner: 'mouse-b' }])
      .map((row) => row.name),
    ['q', 'p'],
  );
});

async function bootGeneric(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-thread-visibility-'));
  const tokenFile = path.join(root, 'auth.json');
  const token = 'thread-visibility-server-token';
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
      if (serverHandle.listening) await new Promise(resolve => serverHandle.close(resolve));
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
  ctx = build({ config, agents: raw.map(agent => normalizeAgent(agent, workspaces)), roster: raw });
  serverHandle = http.createServer(ctx.app);
  await new Promise(resolve => serverHandle.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${serverHandle.address().port}`;
  const phone = ctx.phoneKeys.pair(ctx.phoneKeys.createCode().code, 'Fixture Phone').token;
  const call = async (method, route, auth, body) => {
    if (method === 'GET' && auth === phone) route = route.replace('/api/', '/api/v1/');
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
    phone,
  };
}

test('generic thread routes enforce private visibility through real scoped, server, and phone auth', async t => {
  const { call, token, mainA, sideA, mainB, phone } = await bootGeneric(t);
  assert.equal((await call('POST', '/api/threads', mainA, {
    name: 'private-a', owner: 'main-a', space: 'private', goal: 'g', next: 'n',
  })).status, 200);
  assert.equal((await call('POST', '/api/threads', mainB, {
    name: 'private-b', owner: 'main-b', space: 'private', goal: 'g', next: 'n',
  })).status, 200);
  assert.equal((await call('POST', '/api/threads', token, {
    name: 'public-a', owner: 'mouse-a', project: 'visibility',
  })).status, 200);

  for (const [auth, claimedOwner] of [[mainA, 'main-a'], [sideA, 'side-a']]) {
    const changed = await call('PATCH', '/api/threads/private-a', auth, {
      field: 'owner', value: claimedOwner,
    });
    assert.equal(changed.status, 200);
    assert.equal(changed.body.data.owner, 'mouse-a');
    assert.equal((await call('GET', '/api/threads/private-a', mainA)).status, 200);
    assert.equal((await call('GET', '/api/threads/private-a', sideA)).status, 200);
  }

  for (const auth of [mainA, sideA]) {
    assert.equal((await call('GET', '/api/threads', auth)).status, 400);
    assert.deepEqual((await call('GET', '/api/threads?limit=50', auth)).body.threads.map(row => row.name), ['public-a']);
    assert.deepEqual((await call('GET', '/api/threads?space=private&limit=50', auth)).body.threads.map(row => row.name), ['private-a']);
    assert.equal((await call('GET', '/api/threads/private-a?discussion=1', auth)).status, 200);
    assert.equal((await call('PATCH', '/api/threads/private-a', auth, { field: 'next', value: 'n2' })).status, 200);
  }
  assert.deepEqual((await call('GET', '/api/threads?limit=50', mainB)).body.threads.map(row => row.name), ['public-a']);
  assert.deepEqual((await call('GET', '/api/threads?space=private&limit=50', mainB)).body.threads.map(row => row.name), ['private-b']);
  const hiddenRead = await call('GET', '/api/threads/private-a', mainB);
  assert.deepEqual(hiddenRead, { status: 404, body: { error: 'thread_not_found' } });
  assert.deepEqual(hiddenRead, await call('GET', '/api/threads/missing', mainB));
  assert.deepEqual(await call('GET', '/api/threads/private-a?discussion=1', mainB),
    await call('GET', '/api/threads/missing?discussion=1', mainB));
  const privateBeforeRejectedWrites = (await call('GET', '/api/threads/private-a', mainA)).body;
  const hiddenCases = privateWriteCases('private-a');
  const missingCases = privateWriteCases('missing');
  for (let index = 0; index < hiddenCases.length; index += 1) {
    const [label, method, route, body] = hiddenCases[index];
    const [, missingMethod, missingRoute, missingBody] = missingCases[index];
    assert.deepEqual(await call(method, route, mainB, body),
      await call(missingMethod, missingRoute, mainB, missingBody), `other mouse ${label}`);
  }
  for (const [kind, auth] of [['server', token], ['phone', phone]]) {
    for (const [label, method, route, body] of hiddenCases) {
      assert.deepEqual(await call(method, route, auth, body),
        { status: 403, body: { error: 'forbidden' } }, `${kind} ${label}`);
    }
  }
  assert.deepEqual((await call('GET', '/api/threads/private-a', mainA)).body,
    privateBeforeRejectedWrites, 'rejected writes leave the private thread byte-for-byte unchanged');
  for (const auth of [mainA, sideA, mainB]) {
    assert.deepEqual(await call('GET', '/api/threads?space=all&limit=50', auth),
      { status: 403, body: { error: 'forbidden' } });
  }
  for (const auth of [token, phone]) {
    assert.deepEqual((await call('GET', '/api/threads?limit=50', auth)).body.threads.map(row => row.name), ['public-a']);
    assert.deepEqual((await call('GET', '/api/threads?space=private&limit=50', auth)).body.threads.map(row => row.name).sort(),
      ['private-a', 'private-b']);
    assert.equal((await call('GET', '/api/threads?space=all&limit=50', auth)).body.threads.length, 3);
    assert.equal((await call('GET', '/api/threads/private-a?discussion=1', auth)).status, 200);
  }
  assert.equal((await call('GET', '/api/threads/private-a', token)).status, 200);
  assert.equal((await call('GET', '/api/threads/private-a', phone)).status, 200);
  assert.equal((await call('POST', '/api/threads', token, {
    name: 'ask-line', owner: 'mouse-a', space: 'private', goal: 'g', next: 'n',
  })).status, 200);
  assert.equal((await call('PATCH', '/api/threads/ask-line', mainA, {
    field: 'space', value: 'public',
  })).status, 200);
  const asked = await call('POST', '/api/threads/ask-line/asks', mainA, { text: 'private decision' });
  assert.equal(asked.status, 201);
  assert.equal((await call('POST', `/api/asks/${asked.body.ask.id}/close`, mainA, {
    decision: 'private answer',
  })).status, 200);
  assert.equal((await call('PATCH', '/api/threads/ask-line', mainA, {
    field: 'space', value: 'private',
  })).status, 200);
  assert.equal((await call('GET', '/api/threads/ask-line', mainB)).status, 404);
  for (const auth of [mainA, sideA, mainB]) {
    for (const query of ['space=all', 'space%5B%5D=all', 'space%5B0%5D=all']) {
      assert.deepEqual(await call('GET', `/api/asks?${query}`, auth),
        { status: 403, body: { error: 'forbidden' } });
    }
    assert.deepEqual(await call('GET', '/api/asks?space=private', auth),
      { status: 200, body: { asks: [] } });
    assert.equal((await call('GET', '/api/asks', auth)).status, 200);
    assert.equal((await call('GET', '/api/asks?space=public', auth)).status, 200);
  }
  for (const auth of [token, phone]) {
    assert.equal((await call('GET', '/api/asks?state=closed&space=all', auth)).status, 400);
    const allAsks = await call('GET', '/api/asks?state=closed&space=all&limit=50', auth);
    assert.equal(allAsks.status, 200);
    assert.equal(allAsks.body.asks.some(ask => ask.thread === 'ask-line' && ask.text === 'private decision'), true);
  }
  assert.deepEqual(await call('PATCH', '/api/threads/private-a', token, { field: 'next', value: 'x' }),
    { status: 403, body: { error: 'forbidden' } });
  assert.deepEqual(await call('PATCH', '/api/threads/private-a', phone, { field: 'next', value: 'x' }),
    { status: 403, body: { error: 'forbidden' } });
  assert.equal((await call('PATCH', '/api/threads/public-a', mainB, { field: 'space', value: 'private' })).status, 403);
  assert.equal((await call('PATCH', '/api/threads/public-a', token, { field: 'space', value: 'private' })).status, 403);
  assert.equal((await call('PATCH', '/api/threads/public-a', phone, { field: 'space', value: 'private' })).status, 403);
  const projectFlip = await call('PATCH', '/api/threads/public-a', mainA, {
    field: 'space', value: 'private',
  });
  assert.equal(projectFlip.status, 400);
  assert.equal(projectFlip.body.error, 'bad_state');

  const ownerOutcomes = new Map([
    ['PATCH next', [200, null]], ['PATCH owner', [200, null]], ['PATCH space', [200, null]],
    ['plan', [400, 'private_no_plan']], ['uncheck', [400, 'private_no_plan']],
    ['log', [200, null]], ['finish', [400, 'bad_state']], ['archive', [200, null]],
    ['asks', [400, 'private_no_asks']], ['start', [200, null]], ['tick', [200, null]],
    ['close', [200, null]],
  ]);
  for (const [ownerKind, auth, claimedOwner] of [
    ['main', mainA, 'main-a'], ['side', sideA, 'side-a'],
  ]) {
    for (let index = 0; index < ownerOutcomes.size; index += 1) {
      const name = `${ownerKind}-owner-write-${index}`;
      assert.equal((await call('POST', '/api/threads', auth, {
        name, space: 'private', goal: 'g', next: 'n',
      })).status, 200);
      const [label, method, route, body] = privateWriteCases(name, claimedOwner)[index];
      const result = await call(method, route, auth, body);
      const [status, error] = ownerOutcomes.get(label);
      assert.deepEqual([result.status, result.body.error || null], [status, error], `${ownerKind} owner ${label}`);
      if (status === 200) {
        assert.equal(result.body.ok, true, `${ownerKind} owner ${label} success envelope`);
        assert.equal(result.body.data.owner, 'mouse-a', `${ownerKind} owner ${label} keeps canonical owner`);
      }
    }
  }
});

async function bootHome(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-home-thread-visibility-'));
  const localToken = 'home-thread-local-token';
  const homeToken = 'home-thread-upstream-token';
  const tokenFile = path.join(root, 'auth.json');
  const homeTokenFile = path.join(root, 'home-auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: localToken }), { mode: 0o600 });
  fs.writeFileSync(homeTokenFile, JSON.stringify({ token: homeToken }), { mode: 0o600 });
  const rows = new Map([
    ['private-a', { thread: 'private-a', owner: 'mouse-a', space: '私有', status: '新想法', goal: 'g', next: 'n' }],
    ['private-b', { thread: 'private-b', owner: 'mouse-b', space: '私有', status: '新想法', goal: 'g', next: 'n' }],
    ['public-a', { thread: 'public-a', owner: 'mouse-a', space: '公共', status: '讨论中', goal: 'g', next: 'n' }],
    ['special-own', { thread: 'special-own', owner: 'special', space: 'special', status: '进行中', goal: 'g', next: 'n' }],
  ]);
  const upstream = { requests: [], failDetail: new Set(), detailPayloads: new Map() };
  let upstreamServer;
  let ctx;
  let serverHandle;
  t.after(async () => {
    ctx?.homeBridge?.destroy();
    if (ctx) {
      ctx.meetings.detach(); ctx.projectDocuments.detach(); ctx.hub.detach(); ctx.dispatcher.detach();
      ctx.lifetick.stop(); ctx.manager.destroyAll(); ctx.logbook.close(); await ctx.store.close();
    }
    for (const server of [serverHandle, upstreamServer]) {
      if (!server) continue;
      server.closeAllConnections?.();
      if (server.listening) await new Promise(resolve => server.close(resolve));
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  upstreamServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
      const url = new URL(req.url, 'http://fixture');
      upstream.requests.push({ method: req.method, path: req.url, body });
      const detailName = url.pathname.startsWith('/api/threads/')
        ? decodeURIComponent(url.pathname.slice('/api/threads/'.length).split('/')[0]) : null;
      if (req.method === 'GET' && detailName && upstream.failDetail.has(detailName)) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'failed', message: 'failed' } }));
        return;
      }
      let payload;
      if (req.method === 'GET' && url.pathname === '/api/threads' && url.searchParams.get('space') === '工作') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'bad_space', message: 'space is one of: 公共, 私有, all' } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/threads') {
        const space = url.searchParams.get('space');
        let selected = [...rows.values()].filter(row => (
          space === '私有' ? row.space === '私有'
            : space === 'all' ? true
              : space === 'special' ? row.space === 'special'
                : row.space === '公共'
        ));
        for (const key of ['owner', 'status']) {
          const values = url.searchParams.getAll(key).flatMap(value => value.split(','));
          if (values.length) selected = selected.filter(row => values.includes(row[key]));
        }
        const limit = Number(url.searchParams.get('limit') || 50);
        const offset = Number(url.searchParams.get('cursor') || 0);
        payload = url.searchParams.has('limit') ? { threads: selected.slice(offset, offset + limit),
          nextCursor: offset + limit < selected.length ? String(offset + limit) : null } : { threads: selected };
      } else if (req.method === 'GET' && url.pathname === '/api/asks') {
        payload = { asks: [{ id: 'ask-visible', thread: 'public-a', text: 'visible' }] };
      } else if (req.method === 'GET' && detailName) {
        if (upstream.detailPayloads.has(detailName)) {
          payload = upstream.detailPayloads.get(detailName);
        } else {
          const row = rows.get(detailName);
          if (!row) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 'not_found', message: '没有这条线' } }));
            return;
          }
          payload = row;
        }
      } else if (req.method === 'POST' && url.pathname === '/api/threads') {
        const row = { ...body, owner: body.owner, status: '新想法' };
        rows.set(body.thread, row);
        payload = { ok: true, data: row };
      } else if (detailName && ['PATCH', 'PUT', 'POST'].includes(req.method)) {
        payload = { ok: true, data: rows.get(detailName), hint: null };
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'not_found', message: '没有这条线' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise(resolve => upstreamServer.listen(0, '127.0.0.1', resolve));
  const workspaces = [
    { id: 'desk-a', displayName: 'A', workDir: path.join(root, 'a'), homeIdentity: { id: 'mouse-a', aliases: [] } },
    { id: 'desk-b', displayName: 'B', workDir: path.join(root, 'b'), homeIdentity: { id: 'mouse-b', aliases: [] } },
    { id: 'mouse-a', displayName: 'Collision', workDir: path.join(root, 'c') },
  ];
  for (const workspace of workspaces) fs.mkdirSync(workspace.workDir, { recursive: true });
  const raw = [
    { id: 'main-a', workspace: 'desk-a', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'side-a', workspace: 'desk-a', topic: 'side', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'main-b', workspace: 'desk-b', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'main-c', workspace: 'mouse-a', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'mouse-b', transport: 'terminal', terminal: { adapter: 'none' } },
  ];
  const config = {
    host: '127.0.0.1', port: 0, tokenFile, workspaces,
    crewMcp: { url: 'unused-in-test', tokenFile },
    homeBridge: { privateUrl: `http://127.0.0.1:${upstreamServer.address().port}`, tokenFile: homeTokenFile },
    dbPath: path.join(root, 'test.db'), archivePath: path.join(root, 'archive.jsonl'),
    projectsDir: path.join(root, 'projects'), projectDiscoveryFile: path.join(root, 'project-discovery.json'),
    claudeAccountsDir: path.join(root, 'accounts'),
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
  };
  ctx = build({ config, agents: raw.map(agent => normalizeAgent(agent, workspaces)), roster: raw });
  serverHandle = http.createServer(ctx.app);
  await new Promise(resolve => serverHandle.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${serverHandle.address().port}`;
  const phone = ctx.phoneKeys.pair(ctx.phoneKeys.createCode().code, 'Fixture Phone').token;
  const call = async (method, route, auth, body) => {
    if (method === 'GET' && auth === phone) route = route.replace('/api/', '/api/v1/');
    const response = await fetch(base + route, {
      method, headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  return {
    call, upstream, rows, localToken, base,
    mainA: ctx.scopedTokens.create('main-a'), sideA: ctx.scopedTokens.create('side-a'),
    mainB: ctx.scopedTokens.create('main-b'), mainC: ctx.scopedTokens.create('main-c'),
    idMouseB: ctx.scopedTokens.create('mouse-b'),
    phone,
  };
}

test('home thread routes filter private rows and read before every write through real auth', async t => {
  const {
    call, upstream, localToken, mainA, sideA, mainB, mainC, idMouseB, phone,
  } = await bootHome(t);
  for (const auth of [mainA, sideA]) {
    assert.equal((await call('GET', '/api/threads', auth)).status, 400);
    assert.deepEqual((await call('GET', '/api/threads?limit=50', auth)).body.threads.map(row => row.name), ['public-a']);
    assert.deepEqual((await call('GET', '/api/threads?space=private&limit=50', auth)).body.threads.map(row => row.name), ['private-a']);
    assert.equal((await call('GET', '/api/threads/private-a?discussion=1', auth)).status, 200);
    const before = upstream.requests.length;
    assert.equal((await call('PATCH', '/api/threads/private-a', auth, { field: 'next', value: 'next' })).status, 200);
    assert.deepEqual(upstream.requests.slice(before).map(request => request.method), ['GET', 'PATCH']);
  }
  assert.deepEqual((await call('GET', '/api/threads?limit=50', mainB)).body.threads.map(row => row.name), ['public-a']);
  assert.deepEqual((await call('GET', '/api/threads?space=private&limit=50', mainB)).body.threads.map(row => row.name), ['private-b']);
  assert.deepEqual(await call('GET', '/api/threads/private-a', mainB),
    await call('GET', '/api/threads/missing', mainB));
  assert.deepEqual(await call('GET', '/api/threads/private-a?discussion=1', mainB),
    await call('GET', '/api/threads/missing?discussion=1', mainB));
  assert.deepEqual((await call('GET', '/api/threads?space=private&limit=50', mainC)).body, { threads: [], nextCursor: null });
  assert.deepEqual((await call('GET', '/api/threads?space=private&limit=50', idMouseB)).body, { threads: [], nextCursor: null });
  assert.equal((await call('GET', '/api/threads/private-a', mainC)).status, 404);
  assert.equal((await call('GET', '/api/threads/private-b', idMouseB)).status, 404);
  assert.equal((await call('GET', '/api/threads/public-a', mainC)).status, 200);
  const beforeIdentityWrite = upstream.requests.length;
  assert.equal((await call('PATCH', '/api/threads/public-a', mainC, { field: 'next', value: 'x' })).status, 403);
  assert.equal(upstream.requests.length, beforeIdentityWrite);
  const beforeHiddenWrite = upstream.requests.length;
  const hiddenCases = privateWriteCases('private-a');
  const missingCases = privateWriteCases('missing');
  for (let index = 0; index < hiddenCases.length; index += 1) {
    const [label, method, route, body] = hiddenCases[index];
    const [, missingMethod, missingRoute, missingBody] = missingCases[index];
    assert.deepEqual(await call(method, route, mainB, body),
      await call(missingMethod, missingRoute, mainB, missingBody), `other mouse ${label}`);
  }
  assert.deepEqual(
    [...new Set(upstream.requests.slice(beforeHiddenWrite).map(request => request.method))],
    ['GET'],
    'hidden and missing writes only perform the mandatory detail read',
  );
  const beforeBadLog = upstream.requests.length;
  for (const name of ['private-a', 'missing']) {
    const rejected = await call('POST', `/api/threads/${name}/log`, mainB, {
      what: 'ambiguous', check: 1, no_plan_change: true,
    });
    assert.deepEqual(rejected, {
      status: 400, body: {
        error: 'log_intent_ambiguous', detail: 'got check + no_plan_change — send exactly one',
      },
    });
  }
  assert.equal(upstream.requests.length, beforeBadLog, 'ambiguous log intent is local before detail read');
  assert.equal((await call('POST', '/api/threads/private-a/asks', mainA, { text: 'choose' })).status, 201);
  assert.equal(upstream.requests.at(-1).body.who, 'mouse-a');
  for (const [kind, auth] of [['server', localToken], ['phone', phone]]) {
    assert.deepEqual((await call('GET', '/api/threads?limit=50', auth)).body.threads.map(row => row.name), ['public-a']);
    assert.deepEqual((await call('GET', '/api/threads?space=private&limit=50', auth)).body.threads.map(row => row.name).sort(),
      ['private-a', 'private-b']);
    assert.equal((await call('GET', '/api/threads/private-a', auth)).status, 200);
    assert.equal((await call('GET', '/api/threads/private-a?discussion=1', auth)).status, 200);
    const beforeDeniedWrites = upstream.requests.length;
    for (const [label, method, route, body] of hiddenCases) {
      assert.deepEqual(await call(method, route, auth, body), {
        status: 403, body: { error: kind === 'phone' ? 'forbidden' : '这个窗口没有家里身份，写不进家里的线程库' },
      }, `${kind} ${label}`);
    }
    assert.deepEqual(upstream.requests.slice(beforeDeniedWrites).filter(request => request.method !== 'GET'), [],
      `${kind} writes never reach upstream`);
  }
  for (const auth of [mainA, sideA, mainB]) {
    for (const query of ['space=all', 'space%5B%5D=all', 'space%5B0%5D=all', 'space%5B%5D=special']) {
      const before = upstream.requests.length;
      assert.deepEqual(await call('GET', `/api/threads?${query}&limit=50`, auth),
        { status: 403, body: { error: 'forbidden' } });
      assert.equal(upstream.requests.length, before, `thread list ${query} never reaches upstream`);
    }
    const beforeSpecial = upstream.requests.length;
    assert.deepEqual(await call('GET', '/api/threads?space=special&limit=50', auth),
      { status: 403, body: { error: 'forbidden' } });
    assert.equal(upstream.requests.length, beforeSpecial);
    assert.deepEqual((await call('GET', '/api/threads/special-own', auth)).body.name, 'special-own');
  }
  for (const auth of [localToken, phone]) {
    assert.equal((await call('GET', '/api/threads?space=all&limit=50', auth)).body.threads.length, 4);
    assert.deepEqual((await call('GET', '/api/threads?space=special&limit=50', auth)).body.threads.map(row => row.name),
      ['special-own']);
  }
  for (const auth of [mainA, sideA, mainB]) {
    for (const query of ['space=all', 'space%5B%5D=all', 'space%5B0%5D=all']) {
      const before = upstream.requests.length;
      assert.deepEqual(await call('GET', `/api/asks?${query}`, auth),
        { status: 403, body: { error: 'forbidden' } });
      assert.equal(upstream.requests.length, before, `asks ${query} never reaches upstream`);
    }
    const beforeEmpty = upstream.requests.length;
    assert.deepEqual(await call('GET', '/api/asks?space=special', auth),
      { status: 200, body: { asks: [] } });
    assert.equal(upstream.requests.length, beforeEmpty);
    assert.equal((await call('GET', '/api/asks', auth)).status, 200);
    assert.equal((await call('GET', '/api/asks?space=public', auth)).status, 200);
  }
  for (const auth of [localToken, phone]) {
    assert.equal((await call('GET', '/api/asks?space=all', auth)).status, 200);
  }
  assert.equal((await call('PATCH', '/api/threads/public-a', mainB, { field: 'space', value: 'private' })).status, 403);
  assert.equal((await call('PATCH', '/api/threads/public-a', localToken, { field: 'space', value: 'private' })).status, 403);
  assert.equal((await call('PATCH', '/api/threads/public-a', phone, { field: 'space', value: 'private' })).status, 403);
  assert.equal((await call('PATCH', '/api/threads/public-a', mainA, { field: 'space', value: 'private' })).status, 200);
  for (const [ownerKind, auth, claimedOwner] of [
    ['main', mainA, 'main-a'], ['side', sideA, 'side-a'],
  ]) {
    for (const [label, method, route, body] of privateWriteCases('private-a', claimedOwner)) {
      const beforeOwnerWrite = upstream.requests.length;
      const result = await call(method, route, auth, body);
      assert.equal(result.status, label === 'asks' ? 201 : 200, `${ownerKind} owner ${label}`);
      assert.equal(result.body.ok, true, `${ownerKind} owner ${label} success envelope`);
      assert.equal(result.body.data.owner, 'mouse-a', `${ownerKind} owner ${label} keeps canonical owner`);
      const upstreamMethod = label === 'plan' ? 'PUT' : method;
      assert.deepEqual(upstream.requests.slice(beforeOwnerWrite).map(request => request.method),
        ['GET', upstreamMethod], `${ownerKind} owner ${label} pre-reads then forwards`);
      if (label === 'PATCH owner') assert.equal(lastUpstreamWrite(upstream).body.owner, 'mouse-a');
    }
  }
  const created = await call('POST', '/api/threads', mainA, {
    name: 'created-private', owner: 'main-a', space: 'private', goal: 'g', next: 'n',
  });
  assert.equal(created.status, 200);
  assert.equal(lastUpstreamWrite(upstream).body.owner, 'mouse-a');
  const offline = { status: 502, body: { error: '家里连不上，线程和单子暂时读不到' } };
  const noHomeIdentity = {
    status: 403, body: { error: '这个窗口没有家里身份，写不进家里的线程库' },
  };
  const invalidDetails = new Map([
    ['invalid-null', null], ['invalid-array', []], ['invalid-empty', {}],
    ['invalid-blank', { thread: ' ', owner: 'mouse-a', space: '公共' }],
    ['invalid-name', { thread: 42, owner: 'mouse-a', space: '公共' }],
  ]);
  for (const [name, payload] of invalidDetails) {
    upstream.detailPayloads.set(name, payload);
    for (const [label, method, body] of [
      ['read', 'GET', undefined],
      ['write', 'PATCH', { field: 'next', value: 'never' }],
      ['space', 'PATCH', { field: 'space', value: 'private' }],
    ]) {
      const before = upstream.requests.length;
      assert.deepEqual(await call(method, `/api/threads/${name}`, mainA, body), offline, `${name} ${label}`);
      assert.deepEqual(upstream.requests.slice(before).map(request => request.method), ['GET'], `${name} ${label}`);
      assert.equal((await call('GET', '/api/threads/public-a', mainA)).status, 200, `${name} leaves process alive`);
    }
  }
  upstream.detailPayloads.set('invalid-roles', {});
  for (const [kind, auth] of [
    ['side', sideA], ['other mouse', mainB], ['server', localToken], ['phone', phone],
  ]) {
    const beforeRead = upstream.requests.length;
    assert.deepEqual(await call('GET', '/api/threads/invalid-roles', auth), offline, `${kind} malformed read`);
    // 坏的那一份也会留在手上（界面、手机页读到了就存，下次照样是 502）；
    // 鼠的工具永远自己去问。
    if (kind === 'side' || kind === 'other mouse') {
      assert.deepEqual(upstream.requests.slice(beforeRead).map(request => request.method), ['GET']);
    }
    for (const [label, body] of [
      ['write', { field: 'next', value: 'never' }],
      ['space', { field: 'space', value: 'private' }],
    ]) {
      const beforeWrite = upstream.requests.length;
      const expected = kind === 'phone' ? { status: 403, body: { error: 'forbidden' } }
        : kind === 'server' ? noHomeIdentity : offline;
      assert.deepEqual(await call('PATCH', '/api/threads/invalid-roles', auth, body), expected,
        `${kind} malformed ${label}`);
      assert.deepEqual(upstream.requests.slice(beforeWrite).map(request => request.method),
        kind === 'server' || kind === 'phone' ? [] : ['GET']);
    }
    assert.equal((await call('GET', '/api/threads?limit=50', auth)).status, 200, `${kind} malformed detail leaves process alive`);
  }
  upstream.failDetail.add('public-a');
  for (const [kind, auth] of [
    ['main', mainA], ['side', sideA], ['other mouse', mainB], ['server', localToken], ['phone', phone],
  ]) {
    const beforeRead = upstream.requests.length;
    assert.deepEqual(await call('GET', '/api/threads/public-a', auth), offline, `${kind} failed read`);
    assert.deepEqual(upstream.requests.slice(beforeRead).map(request => request.method), ['GET']);
    for (const [label, body] of [
      ['write', { field: 'next', value: 'never' }],
      ['space', { field: 'space', value: 'private' }],
    ]) {
      const beforeWrite = upstream.requests.length;
      const expected = kind === 'phone' ? { status: 403, body: { error: 'forbidden' } }
        : kind === 'server' ? noHomeIdentity : offline;
      assert.deepEqual(await call('PATCH', '/api/threads/public-a', auth, body), expected,
        `${kind} failed pre-read ${label}`);
      assert.deepEqual(upstream.requests.slice(beforeWrite).map(request => request.method),
        kind === 'server' || kind === 'phone' ? [] : ['GET']);
    }
    assert.equal((await call('GET', '/api/threads?limit=50', auth)).status, 200, `${kind} failed detail leaves process alive`);
  }
});

// 「手上有上一份就先回」只给界面（server）和手机页（phone）。鼠的工具（scoped）和设备（device）
// 永远自己去家里拿：鼠是照读到的状态动手的，给一份旧的它会以为刚写的那下没成、再写一次。
test('home reads: interface and phone take the last copy, a mouse tool always asks', async t => {
  const { call, upstream, rows, localToken, mainA, phone } = await bootHome(t);
  const reads = () => upstream.requests.filter(request => request.path === '/api/threads/public-a?paged=1').length;

  assert.equal((await call('GET', '/api/threads/public-a', localToken)).body.next, 'n');   // 界面先读一份
  const warmed = reads();
  rows.get('public-a').next = '改过了';

  // 鼠的工具永远真的去问：家里改完以后的它马上看得到（拿手上那份旧的就会以为没改成）
  assert.equal((await call('GET', '/api/threads/public-a', mainA)).body.next, '改过了');
  assert.ok(reads() > warmed, '鼠那一路要真的去问家里');
  // 界面手上那份还在窗口里：照旧回它（超过 5 分钟没刷新成功、这次又取不到才报错）
  assert.equal((await call('GET', '/api/threads/public-a', localToken)).body.next, 'n');
  assert.equal((await call('GET', '/api/threads/public-a', phone)).body.next, 'n');

  // 家里读不动了：界面、手机页照旧回手上那份；鼠的那一路就是 502，不拿旧的顶上
  upstream.failDetail.add('public-a');
  assert.equal((await call('GET', '/api/threads/public-a', localToken)).status, 200);
  assert.deepEqual(await call('GET', '/api/threads/public-a', mainA),
    { status: 502, body: { error: '家里连不上，线程和单子暂时读不到' } });
});

async function crewClient(t, base, agent, token) {
  const client = new Client({ name: 'thread-visibility-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp/crew`), {
    requestInit: { headers: { Authorization: `Bearer ${token}`, 'X-Mousecrew-Agent': agent } },
  });
  await client.connect(transport);
  t.after(() => client.close());
  return client;
}

function toolData(result) {
  return JSON.parse(result.content[0].text);
}

test('generic crew thread tools delegate a side window as its workspace mouse', async t => {
  const { base, sideA, mainB } = await bootGeneric(t);
  const side = await crewClient(t, base, 'side-a', sideA);
  const other = await crewClient(t, base, 'main-b', mainB);
  const created = await side.callTool({ name: 'thread_new', arguments: {
    name: 'tool-private', space: 'private', goal: 'g', next: 'n',
  } });
  assert.equal(created.isError, undefined);
  assert.equal(toolData(created).data.owner, 'mouse-a');
  const setOwner = await side.callTool({ name: 'thread_set', arguments: {
    name: 'tool-private', field: 'owner', value: 'mouse-a',
  } });
  assert.equal(setOwner.isError, undefined);
  assert.equal(toolData(setOwner).data.owner, 'mouse-a');
  assert.deepEqual(toolData(await side.callTool({ name: 'thread_list', arguments: { space: 'private' } }))
    .threads.map(row => row.name), ['tool-private']);
  const shown = await side.callTool({ name: 'thread_show', arguments: { name: 'tool-private', discussion: true } });
  assert.equal(toolData(shown).owner, 'mouse-a');
  assert.equal(toolData(shown).hint,
    '要开始做下一步了吗？开始了说一声（thread_start）；做完回来打勾（thread_tick）。');
  for (const name of ['thread_start', 'thread_tick', 'thread_done']) {
    const hiddenAction = await other.callTool({ name, arguments: { name: 'tool-private' } });
    const missingAction = await other.callTool({ name, arguments: { name: 'missing' } });
    assert.equal(hiddenAction.isError, true);
    assert.deepEqual(toolData(hiddenAction), toolData(missingAction), `other mouse ${name}`);
    const result = await side.callTool({ name, arguments: { name: 'tool-private' } });
    assert.equal(result.isError, undefined, `${name}: ${result.content[0].text}`);
  }
  const completed = toolData(await side.callTool({ name: 'thread_show', arguments: { name: 'tool-private' } }));
  assert.equal(completed.status, 'done');
  assert.equal(completed.next, '');
  assert.equal(completed.hint, null);
  const hidden = await other.callTool({ name: 'thread_show', arguments: { name: 'tool-private' } });
  const missing = await other.callTool({ name: 'thread_show', arguments: { name: 'missing' } });
  assert.equal(hidden.isError, true);
  assert.deepEqual(toolData(hidden), toolData(missing));
});

test('home crew thread tools delegate a side window as its home identity', async t => {
  const { base, sideA, mainB, upstream } = await bootHome(t);
  const side = await crewClient(t, base, 'side-a', sideA);
  const other = await crewClient(t, base, 'main-b', mainB);
  assert.deepEqual(toolData(await side.callTool({ name: 'thread_list', arguments: { space: 'private' } }))
    .threads.map(row => row.name), ['private-a']);
  const shown = await side.callTool({ name: 'thread_show', arguments: { name: 'private-a' } });
  assert.equal(toolData(shown).owner, 'mouse-a');
  assert.equal(toolData(shown).hint,
    '要开始做下一步了吗？开始了说一声（thread_start）；做完回来打勾（thread_tick）。');
  for (const name of ['thread_start', 'thread_tick', 'thread_done']) {
    const hiddenAction = await other.callTool({ name, arguments: { name: 'private-a' } });
    const missingAction = await other.callTool({ name, arguments: { name: 'missing' } });
    assert.equal(hiddenAction.isError, true);
    assert.deepEqual(toolData(hiddenAction), toolData(missingAction), `other mouse ${name}`);
  }
  const created = await side.callTool({ name: 'thread_new', arguments: {
    name: 'home-tool-private', space: 'private', goal: 'g', next: 'n',
  } });
  assert.equal(created.isError, undefined);
  assert.equal(lastUpstreamWrite(upstream).body.owner, 'mouse-a');
  for (const name of ['thread_start', 'thread_tick', 'thread_done']) {
    const result = await side.callTool({ name, arguments: { name: 'private-a' } });
    assert.equal(result.isError, undefined, `${name}: ${result.content[0].text}`);
    assert.equal(lastUpstreamWrite(upstream).body.who, 'mouse-a');
  }
  const hidden = await other.callTool({ name: 'thread_show', arguments: { name: 'private-a' } });
  const missing = await other.callTool({ name: 'thread_show', arguments: { name: 'missing' } });
  assert.equal(hidden.isError, true);
  assert.deepEqual(toolData(hidden), toolData(missing));
});

const runCli = promisify(execFile);
const CLI = path.resolve(__dirname, '../bin/mousecrew.js');

async function listedPlans(base, token, args = []) {
  const { stdout } = await runCli(process.execPath, [CLI, 'thread', 'list', ...args], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, MOUSECREW_URL: base, MOUSECREW_TOKEN: token },
  });
  return Object.fromEntries(stdout.split('\n').filter(line => line.trim()).map((line) => {
    const [, , plan, name] = line.trim().split(/\s+/);
    return [name, plan];
  }));
}

// The server's list rows carry progress and no plan; the command has to print them instead of dying on the first row.
test('home thread list on the command line prints server progress for rows without a plan', async t => {
  const { base, rows, mainA } = await bootHome(t);
  const row = (thread, space, progress) => ({
    thread, owner: 'mouse-a', space, status: '进行中', goal: 'g', next: 'n', progress,
  });
  rows.set('progress-some', row('progress-some', '公共', { done: 2, total: 13, current_idx: 3 }));
  rows.set('progress-none', row('progress-none', '公共', { done: 0, total: 0, current_idx: null }));
  rows.set('progress-private', row('progress-private', '私有', { done: 1, total: 4, current_idx: 2 }));
  const listed = await listedPlans(base, mainA);
  assert.equal(listed['progress-some'], '2/13');
  assert.equal(listed['progress-none'], '-');
  assert.equal(listed['public-a'], '-', 'a row with neither field still prints');
  const privateRows = await listedPlans(base, mainA, ['--space', 'private']);
  assert.equal(privateRows['progress-private'], '1/4');
  assert.equal(privateRows['private-a'], '-');
});

// Local rows carry the plan itself and no progress; their column stays what it was.
test('generic thread list on the command line keeps counting the local plan', async t => {
  const { base, call, token, mainA } = await bootGeneric(t);
  assert.equal((await call('POST', '/api/threads', token, {
    name: 'plan-line', owner: 'mouse-a', project: 'visibility',
  })).status, 200);
  assert.equal((await call('POST', '/api/threads', token, {
    name: 'bare-line', owner: 'mouse-a', project: 'visibility',
  })).status, 200);
  assert.equal((await call('POST', '/api/threads/plan-line/plan', mainA, { items: ['one', 'two'] })).status, 200);
  assert.equal((await call('POST', '/api/threads/plan-line/log', mainA, {
    what: 'first done', check: 1, evidence: 'seen in the fixture',
  })).status, 200);
  const listed = await listedPlans(base, mainA);
  assert.equal(listed['plan-line'], '1/2');
  assert.equal(listed['bare-line'], '-');
});

// A detail row that passes the name check but cannot be converted is a failed read: 502 for everyone, nothing written.
// The bounded fetch makes a request left hanging fail here instead of stalling the whole run.
test('home pre-read of a row that cannot be converted answers 502 and keeps serving', async t => {
  const { base, upstream, localToken, mainA, mainB } = await bootHome(t);
  const within = async (method, route, auth, body) => {
    const response = await fetch(base + route, {
      method, signal: AbortSignal.timeout(5000),
      headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const offline = { status: 502, body: { error: '家里连不上，线程和单子暂时读不到' } };
  const line = { owner: 'mouse-a', space: '公共', status: '进行中', goal: 'g', next: 'n' };
  upstream.detailPayloads.set('null-in-plan', { ...line, thread: 'null-in-plan', plan: [null] });
  upstream.detailPayloads.set('null-in-branches', { ...line, thread: 'null-in-branches', branches: [null] });
  for (const name of ['null-in-plan', 'null-in-branches']) {
    const before = upstream.requests.length;
    for (const [kind, auth] of [['mouse a', mainA], ['mouse b', mainB], ['server', localToken]]) {
      assert.deepEqual(await within('GET', `/api/threads/${name}`, auth), offline, `${name} ${kind} read`);
    }
    assert.deepEqual(await within('PATCH', `/api/threads/${name}`, mainA, { field: 'next', value: 'never' }),
      offline, `${name} write`);
    assert.deepEqual(await within('PATCH', `/api/threads/${name}`, mainA, { field: 'space', value: 'private' }),
      offline, `${name} space`);
    assert.deepEqual([...new Set(upstream.requests.slice(before).map(request => request.method))], ['GET'],
      `${name} never reaches an upstream write`);
    assert.equal((await within('GET', '/api/threads/public-a', mainA)).status, 200, `${name} leaves the route serving`);
  }
});

// Public threads do not pass the private door: another mouse's write is forwarded, signed as that mouse.
test('home public thread writes from another mouse still reach upstream', async t => {
  const { call, upstream, mainB } = await bootHome(t);
  for (const [label, method, route, body, upstreamMethod] of [
    ['next', 'PATCH', '/api/threads/public-a', { field: 'next', value: 'from b' }, 'PATCH'],
    ['log', 'POST', '/api/threads/public-a/log', { what: 'from b', no_plan_change: true }, 'POST'],
    ['plan', 'POST', '/api/threads/public-a/plan', { items: ['from b'] }, 'PUT'],
    ['promote', 'POST', '/api/threads/public-a/promote', { design_doc: 'd.md', plan_items: ['from b'], next: 'n' }, 'POST'],
    ['demote', 'POST', '/api/threads/public-a/demote', { why: 'from b' }, 'POST'],
  ]) {
    const before = upstream.requests.length;
    const result = await call(method, route, mainB, body);
    assert.equal(result.status, 200, label);
    assert.equal(result.body.ok, true, label);
    assert.deepEqual(upstream.requests.slice(before).map(request => request.method), ['GET', upstreamMethod], label);
  }
});

// The default scope and the public scope keep reaching upstream and hand back what it said.
test('home asks list for a mouse forwards the default and public scopes untouched', async t => {
  const { call, upstream, mainA, mainB } = await bootHome(t);
  const expected = { status: 200, body: { asks: [{ id: 'ask-visible', thread: 'public-a', text: 'visible' }] } };
  for (const auth of [mainA, mainB]) {
    assert.deepEqual(await call('GET', '/api/asks', auth), expected);
    assert.equal(upstream.requests.at(-1).path, '/api/asks');
    assert.deepEqual(await call('GET', '/api/asks?space=public', auth), expected);
    assert.equal(new URL(upstream.requests.at(-1).path, 'http://fixture').searchParams.get('space'), '公共');
  }
});

// The retired scope word is refused as a bad value (400), not as a permission problem (403).
test('a mouse token listing the retired scope word gets 400 on both versions', async t => {
  const generic = await bootGeneric(t);
  assert.deepEqual(await generic.call('GET', `/api/threads?space=${encodeURIComponent('工作')}&limit=50`, generic.mainA), {
    status: 400, body: { error: 'bad_space', detail: 'space is one of: public, private, all' },
  });
  const home = await bootHome(t);
  assert.deepEqual(await home.call('GET', `/api/threads?space=${encodeURIComponent('工作')}&limit=50`, home.mainA), {
    status: 400, body: { error: 'bad_space', detail: 'space is one of: 公共, 私有, all' },
  });
  assert.ok(home.upstream.requests.some(request => new URL(request.path, 'http://fixture').searchParams.get('space') === '工作'));
});

// Handing your own private thread to somebody else stops at the token check, on both versions.
test('the owner cannot assign a private thread to another mouse on either version', async t => {
  const refused = { status: 403, body: { error: 'agent identity does not match token' } };
  const generic = await bootGeneric(t);
  assert.equal((await generic.call('POST', '/api/threads', generic.mainA, {
    name: 'private-a', owner: 'main-a', space: 'private', goal: 'g', next: 'n',
  })).status, 200);
  for (const value of ['main-b', 'mouse-b']) {
    assert.deepEqual(await generic.call('PATCH', '/api/threads/private-a', generic.mainA, { field: 'owner', value }),
      refused, `generic ${value}`);
  }
  assert.equal((await generic.call('GET', '/api/threads/private-a', generic.mainA)).body.owner, 'mouse-a');
  const home = await bootHome(t);
  const before = home.upstream.requests.length;
  for (const value of ['main-b', 'mouse-b']) {
    assert.deepEqual(await home.call('PATCH', '/api/threads/private-a', home.mainA, { field: 'owner', value }),
      refused, `home ${value}`);
  }
  assert.equal(home.upstream.requests.length, before, 'home refusal never reaches upstream');
});

// An ask closed while the thread was public must not follow it into another mouse's default list once it turns private.
test('a closed ask on a thread flipped private stays out of another mouse list body', async t => {
  const { call, token, mainA, mainB } = await bootGeneric(t);
  for (const name of ['flipped-line', 'open-line']) {
    assert.equal((await call('POST', '/api/threads', token, {
      name, owner: 'mouse-a', space: 'private', goal: 'g', next: 'n',
    })).status, 200);
    assert.equal((await call('PATCH', `/api/threads/${name}`, mainA, {
      field: 'space', value: 'public',
    })).status, 200);
    const asked = await call('POST', `/api/threads/${name}/asks`, mainA, { text: `question on ${name}` });
    assert.equal(asked.status, 201);
    assert.equal((await call('POST', `/api/asks/${asked.body.ask.id}/close`, mainA, {
      decision: `decision on ${name}`,
    })).status, 200);
  }
  assert.equal((await call('PATCH', '/api/threads/flipped-line', mainA, {
    field: 'space', value: 'private',
  })).status, 200);
  for (const query of ['state=closed', 'state=closed&space=public']) {
    assert.equal((await call('GET', `/api/asks?${query}`, mainB)).status, 400);
    const listed = await call('GET', `/api/asks?${query}&limit=50`, mainB);
    assert.equal(listed.status, 200, query);
    assert.deepEqual(listed.body.asks.map(ask => ask.thread), ['open-line'], query);
    const text = JSON.stringify(listed.body);
    assert.equal(text.includes('flipped-line'), false, `${query} thread name`);
    assert.equal(text.includes('question on flipped-line'), false, `${query} question`);
    assert.equal(text.includes('decision on flipped-line'), false, `${query} decision`);
  }
  const all = await call('GET', '/api/asks?state=closed&space=all&limit=50', token);
  assert.deepEqual(all.body.asks.map(ask => ask.thread).sort(), ['flipped-line', 'open-line']);
});

// The admin token has no name, so a person on the command line says who acts; a fake server cannot show this, the real one requires who.
test('promote and demote carry --who to the real server under the admin token', async t => {
  const { base, token } = await bootGeneric(t);
  const run = (...args) => runCli(process.execPath, [CLI, 'thread', ...args], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, MOUSECREW_URL: base, MOUSECREW_TOKEN: token },
  });
  await run('new', 'pub', '--owner', 'mouse-a', '--project', 'visibility', '--goal', 'g');
  await assert.rejects(run('promote', 'pub', '--design-doc', 'd.md'), /who/);
  assert.match((await run('promote', 'pub', '--who', 'mouse-a', '--design-doc', 'd.md', '--plan-items', 'a\nb')).stdout, /pub -> building/);
  assert.match((await run('demote', 'pub', '--who', 'mouse-a', '--why', 'wrong')).stdout, /pub -> discussing/);
});
