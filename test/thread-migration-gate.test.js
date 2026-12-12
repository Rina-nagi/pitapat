// test/thread-migration-gate.test.js — the refused-rebuild write door.
//
// An old database whose migration fails (a dangling prev —
// counterexample) still boots: every write on /api/threads and /api/asks
// answers 400 migration_pending and the process keeps serving reads, while
// writes on other paths (an order) are untouched. Fixing the row and
// reopening migrates and reopens the door.

const test = require('node:test');
const cleanupDirs = [];
test.after(() => {
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
});
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { DatabaseSync } = require('node:sqlite');

const { build } = require('../src/server');
const { normalizeAgent } = require('../src/config');
const { makeOldDb, oldThreadInsert } = require('./old-threads-fixture');

const TOKEN = 'test-token';
const CREW = [
  normalizeAgent({ id: 'shu', transport: 'terminal', terminal: { adapter: 'none' } }),
];

async function boot(t, { dbPath, homeBridge = null, workspaces = null, agents = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-gate-'));
  const tokenFile = path.join(dir, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }));
  fs.chmodSync(tokenFile, 0o600);
  const config = {
    homeBridge,
    host: '127.0.0.1', port: 0,
    dbPath: dbPath || path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'),
    claudeAccountsDir: path.join(dir, 'claude-accounts'),
    projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    tokenFile,
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
    ...(workspaces ? { workspaces } : {}),
  };
  // Cleanup registers before build(): a build() that throws mid-way leaves a
  // half-built context (its db handles and timers) — without a registered
  // teardown the test process keeps running with no summary.
  let ctx = null;
  let server = null;
  t.after(async () => {
    try { ctx?.meetings.detach(); ctx?.projectDocuments.detach(); ctx?.hub.detach(); ctx?.dispatcher.detach(); } catch {}
    try { ctx?.lifetick.stop(); ctx?.watchdogFollowup?.stop?.(); ctx?.nudger?.stop?.(); } catch {}
    try { ctx?.telegram?.destroy?.(); ctx?.homeBridge?.destroy(); } catch {}
    try { ctx?.manager.destroyAll(); ctx?.logbook.close(); } catch {}
    try { if (ctx?.store?.db?.isOpen !== false) await ctx?.store.close(); } catch {}
    try { server?.closeAllConnections?.(); if (server?.listening) await new Promise((r) => server.close(r)); } catch {}
    // build() throwing midway leaves its fs.watch armed and the worker hanging.
    for (const h of process._getActiveHandles()) {
      try { if (h.constructor.name === 'FSWatcher') h.close(); } catch {}
    }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  ctx = build({ config, agents: agents || CREW, roster: [] });
  server = http.createServer(ctx.app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, route, body, { agent } = {}) => {
    const res = await fetch(base + route, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`,
        ...(agent ? { 'X-Mousecrew-Agent': agent } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try { json = await res.json(); } catch { /* empty */ }
    return { status: res.status, body: json };
  };
  return { call, ctx, config };
}

test('refused migration: thread writes get one 400, reads work, other paths unaffected, process alive', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-gate-db-'));
  cleanupDirs.push(dir);
  // A done thread whose prev points at nothing —
  // the fk_check fails, migrate() retires, the old table keeps serving.
  const dbPath = makeOldDb(dir, {
    rows: [{ name: 'done-old', owner: 'a', status: 'done', snapshot: 'finished' }],
    logs: [['done-old', 'an old line']],
  });
  const prev = new DatabaseSync(dbPath);
  prev.exec('PRAGMA foreign_keys = OFF');
  oldThreadInsert(prev, { name: 'dangling', owner: 'a', status: 'doing', prev: 'ghost' });
  prev.exec('PRAGMA foreign_keys = ON');
  prev.close();
  const probe = new DatabaseSync(dbPath);
  const threadsDDLBefore = probe
    .prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='threads'`).get().sql;
  const rowsBefore = probe.prepare(`SELECT COUNT(*) AS n FROM threads`).get().n;
  probe.close();

  const { call, ctx, config } = await boot(t, { dbPath });
  assert.equal(ctx.store.threadsMigrationFailed, true, 'the flag rides the store');

  // ---- the write door: one answer for every write on the gated paths ----
  const writes = [
    ['POST', '/api/threads', { name: 'x', owner: 'shu' }],
    ['POST', '/api/threads/done-old/promote', { who: 'shu' }],
    ['POST', '/api/threads/done-old/demote', { who: 'shu' }],
    ['POST', '/api/threads/done-old/start', { who: 'shu' }],
    ['POST', '/api/threads/done-old/tick', { who: 'shu' }],
    ['POST', '/api/threads/done-old/close', { who: 'shu' }],
    // The B2 counterexample itself: reopening a done thread used to hit the
    // old CHECK and take the process down with an unhandled rejection.
    ['PATCH', '/api/threads/done-old', { field: 'status', value: 'building' }],
    ['PATCH', '/api/threads/done-old', { field: 'next', value: 'n' }],
    ['POST', '/api/threads/done-old/plan', { items: ['one'] }],
    ['POST', '/api/threads/done-old/plan/1/check', {}],
    ['POST', '/api/threads/done-old/plan/1/uncheck', {}],
    ['POST', '/api/threads/done-old/log', { who: 'shu', what: 'w' }],
    ['POST', '/api/threads/done-old/finish', { snapshot: 's' }],
    ['POST', '/api/threads/done-old/archive', { why: 'w' }],
    // The asks surface: ask / reply / close live on routes/asks.
    ['POST', '/api/threads/done-old/asks', { who: 'shu', text: 'q' }],
    ['POST', '/api/asks/1/reply', { to: 'shu', cc: [], text: 'r' }],
    ['POST', '/api/asks/1/close', { who: 'shu', decision: 'd' }],
  ];
  for (const [method, route, body] of writes) {
    const r = await call(method, route, body);
    assert.equal(r.status, 400, `${method} ${route} → 400, got ${r.status} ${JSON.stringify(r.body)}`);
    assert.equal(r.body?.error, 'migration_pending', `${method} ${route} → migration_pending`);
  }

  // ---- reads still work ----
  const whole = await call('GET', '/api/threads');
  assert.equal(whole.status, 400);
  assert.equal(whole.body.code, 'list_needs_page');
  const list = await call('GET', '/api/threads?limit=50');
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.threads.map(row => row.name).sort(), ['dangling', 'done-old']);
  const detail = await call('GET', '/api/threads/done-old');
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  const detailRow = detail.body?.data ?? detail.body?.thread ?? detail.body;
  assert.equal(detailRow?.status, 'done', 'the old row reads back with its old word');

  // ---- writes on other paths are not swallowed ----
  const order = await call('POST', '/api/orders', { title: 'unrelated write', who: 'shu' });
  assert.notEqual(order.body?.error, 'migration_pending', 'the gate is path-scoped');
  assert.ok([200, 201].includes(order.status), `POST /api/orders → ${order.status}`);
  // /api/maps mounts AFTER the threads router — a gate registered without its
  // path would swallow it (the unscoped-gate cell).
  const proj = await call('POST', '/api/projects', { name: 'gate-maps' });
  assert.ok([200, 201].includes(proj.status), `POST /api/projects → ${proj.status}`);
  const pid = proj.body?.id || proj.body?.data?.id;
  const mapItem = await call('POST', '/api/maps', { project: pid, text: 'later-route write' });
  assert.equal(mapItem.status, 200, `POST /api/maps → ${mapItem.status} ${JSON.stringify(mapItem.body)}`);
  assert.notEqual(mapItem.body?.error, 'migration_pending', 'the later-mounted write route is untouched');

  // ---- the old table is untouched ----
  const db = new DatabaseSync(dbPath);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM threads`).get().n, rowsBefore,
    'no write reached the old table');
  assert.equal(
    db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='threads'`).get().sql,
    threadsDDLBefore, 'the old CREATE TABLE is unchanged');
  db.close();

  // ---- process still alive ----
  const alive = await call('GET', '/api/threads/done-old');
  assert.equal(alive.status, 200, 'still serving after all those refused writes');

  // ---- fix the row, open again: the migration completes ----
  await ctx.store.close();
  const fix = new DatabaseSync(dbPath);
  fix.exec(`UPDATE threads SET prev = NULL WHERE name = 'dangling'`);
  fix.close();
  const store2 = require('../src/db').open(config.dbPath);
  t.after(() => { if (store2.db?.isOpen !== false) store2.close(); });
  assert.equal(store2.threadsMigrationFailed, false, 'the fixed database migrates');
  assert.equal(store2.thread.get.get('done-old').status, 'done');
  assert.equal(store2.thread.get.get('dangling').status, 'building');
});

test('under a refused migration the asks read scans the old table and answers the right rows', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-gate-db-'));
  cleanupDirs.push(dir);
  const dbPath = makeOldDb(dir, {
    rows: [{ name: 'done-old', owner: 'a', status: 'done', snapshot: 'finished' }],
  });
  const prev = new DatabaseSync(dbPath);
  prev.exec('PRAGMA foreign_keys = OFF');
  oldThreadInsert(prev, { name: 'dangling', owner: 'a', status: 'doing', prev: 'ghost' });
  prev.close();
  const { call } = await boot(t, { dbPath });
  // The contract on a migration-failed database: correct rows, a 200,
  // permission to be slow — the read scans the old table and filters in JS.
  const asks = await call('GET', '/api/asks');
  assert.equal(asks.status, 200, `asks list on the old schema answers 200, got ${asks.status}`);
  const list = asks.body?.asks ?? asks.body;
  assert.equal(list.length, 1, 'the fixture seeds exactly one ask');
  assert.equal(list[0].thread, 'done-old');
  assert.equal(list[0].text, 'q?');
  const alive = await call('GET', '/api/threads/done-old');
  assert.equal(alive.status, 200, 'the process survived the read');
});

test('the self-hosted forwarding layer answers thread writes itself — the gate never sees them', async (t) => {
  // With a homeBridge configured the same /api/threads paths belong
  // to routes/home-data, which forwards upstream — the local migration's
  // verdict must not block that. Any answer that is NOT migration_pending
  // (here: the forwarded call fails against an unreachable upstream) proves
  // the write went through the forwarding layer, not the gate.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-gate-db-'));
  cleanupDirs.push(dir);
  const dbPath = makeOldDb(dir, {
    rows: [{ name: 'done-old', owner: 'a', status: 'done', snapshot: 'finished' }],
  });
  const prev = new DatabaseSync(dbPath);
  prev.exec('PRAGMA foreign_keys = OFF');
  oldThreadInsert(prev, { name: 'dangling', owner: 'a', status: 'doing', prev: 'ghost' });
  prev.close();
  const homeToken = path.join(dir, 'home-token.json');
  fs.writeFileSync(homeToken, JSON.stringify({ token: 'home-tok' }), { mode: 0o600 });
  const { call, ctx } = await boot(t, {
    dbPath,
    homeBridge: { privateUrl: 'http://127.0.0.1:9', publicUrl: 'http://127.0.0.1:9', tokenFile: homeToken },
  });
  assert.equal(ctx.store.threadsMigrationFailed, true);
  const forwarded = await call('POST', '/api/threads', { name: 'x', owner: 'shu' });
  assert.notEqual(forwarded.body?.error, 'migration_pending',
    'home-data owns /api/threads writes when forwarding is on — the gate must not answer');
});

test('opening a side window on a refused migration errors but the process stays up', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-gate-db-'));
  cleanupDirs.push(dir);
  const dbPath = makeOldDb(dir, {
    rows: [{ name: 'old-line', owner: 'a', status: 'doing', kind: 'main' }],
  });
  const prev = new DatabaseSync(dbPath);
  prev.exec('PRAGMA foreign_keys = OFF');
  oldThreadInsert(prev, { name: 'dangling', owner: 'a', status: 'doing', prev: 'ghost' });
  prev.close();
  const { call } = await boot(t, { dbPath, workspaces: [{ id: 'ws', displayName: 'W', workDir: dir }] });
  const options = await call('GET', '/api/window-open-options');
  assert.equal(options.status, 200);
  assert.deepEqual(options.body.workspaces[0].threads, [{ name: 'old-line', project: null }],
    'migration failure keeps old public threads available to opening and handoff choices');
  // The window config must be valid — without it the request dies at
  // validateConfig and never reaches the threads write this cell watches.
  const cfg = { runner: 'pi', pi: { provider: 'anthropic', model: 'pi-test' } };
  // An existing thread: the opener reads it, then refuses to open a branch
  // (old schema has no space column). A brand-new topic would create the
  // main thread — also refused. Both answer an error; neither kills the
  // process (the verdict is "may fail, must not die").
  const existing = await call('POST', '/api/workspaces/ws/windows', { topic: 'old-line', ...cfg });
  assert.ok(existing.status >= 400 && existing.status < 600,
    `old-thread side window errors, got ${existing.status} ${JSON.stringify(existing.body)}`);
  assert.equal(existing.body?.code, 'bad_parent',
    `opening a branch under an old-schema row refuses at metadata validation, got ${JSON.stringify(existing.body)}`);
  // The project must exist in the registry — an id it does not know is
  // refused at metadata validation (bad_project), before the write.
  const proj = await call('POST', '/api/projects', { name: 'p' });
  assert.ok([200, 201].includes(proj.status), `POST /api/projects → ${proj.status}`);
  const pid = proj.body?.id || proj.body?.data?.id;
  assert.ok(pid, `the created project has an id: ${JSON.stringify(proj.body)}`);
  const fresh = await call('POST', '/api/workspaces/ws/windows', { topic: 'brand-new-topic', project: pid, ...cfg });
  assert.ok(fresh.status >= 400 && fresh.status < 600,
    `new-topic side window errors, got ${fresh.status} ${JSON.stringify(fresh.body)}`);
  assert.ok(fresh.body?.error, 'the error is reported, not a crash');
  // Every earlier gate — config, project-exists — sits before the threads
  // write; the failure must come from the old-schema write itself (a
  // missing-column error), not from any of them.
  for (const early of ['invalid_mouse_config', 'bad_project']) {
    assert.notEqual(fresh.body?.code, early,
      `the request must get past ${early} and into the threads write, got ${JSON.stringify(fresh.body)}`);
  }
  assert.match(fresh.body?.error || '', /no column named space/,
    `the refusal is the old-schema write itself (space column missing), got ${JSON.stringify(fresh.body)}`);
  const alive = await call('GET', '/api/threads/old-line');
  assert.equal(alive.status, 200, 'the process survived both refused openings');
});

test('the self-hosted forward really reaches the upstream, verified at the receiver (non-blocker)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-gate-db-'));
  cleanupDirs.push(dir);
  const dbPath = makeOldDb(dir, {
    rows: [{ name: 'done-old', owner: 'a', status: 'done', snapshot: 'finished' }],
  });
  const prev = new DatabaseSync(dbPath);
  prev.exec('PRAGMA foreign_keys = OFF');
  oldThreadInsert(prev, { name: 'dangling', owner: 'a', status: 'doing', prev: 'ghost' });
  prev.close();
  // A fake upstream that records what it receives.
  const received = [];
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, data: { thread: 'x', status: '新想法' } }));
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  t.after(() => upstream.close());
  const homeToken = path.join(dir, 'home-token.json');
  fs.writeFileSync(homeToken, JSON.stringify({ token: 'home-tok' }), { mode: 0o600 });
  const homeAgent = normalizeAgent({ id: 'win-home', workspace: 'seat',
    transport: 'terminal', terminal: { adapter: 'none' },
    workspaceIdentity: { id: 'home-self', aliases: [] } },
    [{ id: 'seat', displayName: 'S', workDir: dir, homeIdentity: { id: 'home-self', aliases: [] } }]);
  const { call, ctx } = await boot(t, {
    dbPath, agents: [homeAgent],
    workspaces: [{ id: 'seat', displayName: 'S', workDir: dir, homeIdentity: { id: 'home-self', aliases: [] } }],
    homeBridge: { privateUrl: `http://127.0.0.1:${upstream.address().port}`, publicUrl: `http://127.0.0.1:${upstream.address().port}`, tokenFile: homeToken },
  });
  assert.equal(ctx.store.threadsMigrationFailed, true);
  const forwarded = await call('POST', '/api/threads', { name: 'x', owner: 'home-self' }, { agent: 'win-home' });
  assert.equal(forwarded.status, 200, `the forwarding layer answered: ${forwarded.status} ${JSON.stringify(forwarded.body)}`);
  assert.equal(received.length, 1, 'the fake upstream received the forwarded write');
  assert.equal(received[0].method, 'POST');
  assert.match(received[0].url, /\/api\/threads$/);
  assert.equal(JSON.parse(received[0].body).thread, 'x');
});
