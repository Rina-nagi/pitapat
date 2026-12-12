'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const REPO = path.join(__dirname, '..');
// Bundle checkouts have no origin/main; keep the pre-change baseline after merging too.
const BASELINE_COMMIT = '1e7e92bd1ae661fe39c24affaed2f3b0af112d6e';
function baselineMissing() {
  try {
    execFileSync('git', ['cat-file', '-e', `${BASELINE_COMMIT}^{commit}`], { cwd: REPO, stdio: 'ignore' });
    return false;
  } catch {
    return `baseline commit ${BASELINE_COMMIT} is not in this checkout (shallow clone or source snapshot without history)`;
  }
}
const SKIP_WITHOUT_BASELINE = { skip: baselineMissing() };
function untar(buffer, dest) {
  // minimal ustar reader: 512-byte header, octal size, data padded to 512
  let off = 0;
  while (off + 512 <= buffer.length) {
    const head = buffer.subarray(off, off + 512);
    const name = head.subarray(0, 100).toString().replace(/\0.*$/s, '');
    if (!name) break;
    const size = parseInt(head.subarray(124, 136).toString().replace(/\0.*$/s, '').trim() || '0', 8);
    const type = head.subarray(156, 157).toString();
    const target = path.join(dest, name);
    if (type === '5') fs.mkdirSync(target, { recursive: true });
    else if (type === '0' || type === '\0') {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, buffer.subarray(off + 512, off + 512 + size));
    }
    off += 512 + Math.ceil(size / 512) * 512;
  }
}
function baselineSrc(t) {
  // inside the repo so bare requires (express…) resolve the repo's node_modules;
  // unique per test — node:test runs this file's tests concurrently
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-baseline-'));
  const inner = fs.mkdtempSync(path.join(REPO, '.legacy-baseline-'));
  fs.rmSync(dir, { recursive: true, force: true });
  t.after(() => fs.rmSync(inner, { recursive: true, force: true }));
  fs.rmSync(dir, { recursive: true, force: true });
  const out = inner;
  const tar = execFileSync('git', ['archive', BASELINE_COMMIT, 'src', 'kit', 'package.json'], { cwd: REPO, maxBuffer: 64 * 1024 * 1024 });
  untar(tar, out);
  return out;
}

function bootTree(t, root, { dbFile } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-bytes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, 'auth.json');
  const token = 'legacy-bytes-token';
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  const { build } = require(path.join(root, 'src/server.js'));
  const { normalizeAgent } = require(path.join(root, 'src/config.js'));
  const raw = [
    { id: 'backend', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
    { id: 'frontend', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['app'] },
  ];
  const config = {
    host: '127.0.0.1', port: 0,
    tokenFile,
    workspaces: [],
    dbPath: dbFile || path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'),
    claudeAccountsDir: path.join(dir, 'claude-accounts'),
    projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    projects: [
      { id: 'proj-a', name: 'Project A', prefix: 'PA' },
      { id: 'proj-b', name: 'Project B', prefix: 'PB' },
    ],
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
  };
  const ctx = build({ config, agents: raw.map((a) => normalizeAgent(a, [])), roster: raw });
  const server = http.createServer(ctx.app);
  server.keepAliveTimeout = 0;
  t.after(async () => {
    ctx.meetings.detach(); ctx.projectDocuments.detach(); ctx.hub.detach(); ctx.dispatcher.detach();
    ctx.lifetick.stop(); await ctx.manager.destroyAll(); ctx.logbook.close(); await ctx.store.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => { if (server.listening) server.close(resolve); else resolve(); });
  });
  return { ctx, server, dir, token };
}

function seedDatabase(store) {
  // these three tables belong to their modules, not db.js — create them
  require('../src/lib/map-items').createMapItemsStore({ store, config: { records: () => [] } });
  require('../src/lib/thread-watch-store').createThreadWatchStore({ store });
  require('../src/lib/thread-asks').createThreadAsks({
    store, hold: { pauseOrder: () => ({ ok: true }), resumeOrder: () => ({ ok: true }) },
    roster: () => [], mainAgent: { resolve: () => ({}) }, identity: {},
  });
  const stamp = (n) => `2026-01-01 00:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
  const mk = (name, opts = {}) => {
    const { owner = 'backend', status = 'building', kind = 'main', project = '', parent = '', space = 'public' } = opts;
    store.thread.create.run(name, owner, status, space, kind, opts.goal || '', opts.next || '', null, project, parent, null, '');
    if (opts.updated) store.db.prepare('UPDATE threads SET updated_at = ? WHERE name = ?').run(opts.updated, name);
  };
  const insert = store.db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)');
  for (const p of ['proj-a', 'proj-b']) { try { insert.run(p, p); } catch { /* exists */ } }
  // a small but varied set: two projects, branches, a private thread, an
  // archived one, plans with and without orders, log lines in both phases
  mk('alpha', { project: 'proj-a', status: 'building', updated: stamp(10), goal: 'alpha goal\nsecond line' });
  mk('beta', { project: 'proj-a', status: 'discussing', updated: stamp(20) });
  mk('beta-branch', { project: 'proj-a', kind: 'branch', parent: 'beta', status: 'done', updated: stamp(5) });
  mk('gamma', { project: 'proj-b', status: 'done', updated: stamp(30) });
  mk('private-a', { owner: 'backend', status: 'doing', space: 'private', kind: '', updated: stamp(40), goal: 'hidden' });
  mk('archive-me', { project: 'proj-a', updated: stamp(50) });
  store.db.prepare("UPDATE threads SET archived_at = '2026-01-02 00:00:00' WHERE name = 'archive-me'").run();
  for (const [name, idx, done, text] of [
    ['alpha', 1, 1, 'first done'], ['alpha', 2, 0, 'second open'], ['beta', 1, 0, 'only item'],
  ]) store.threadPlan.insert.run(name, idx, done, text);
  for (const [name, what, phase] of [
    ['alpha', 'discussed this', 'discussing'], ['alpha', 'built that', 'building'], ['beta', 'talked', 'discussing'],
  ]) {
    store.db.prepare('INSERT INTO thread_log (thread_name, who, what, phase) VALUES (?, ?, ?, ?)').run(name, 'backend', what, phase);
  }
  // map items across both projects
  store.db.exec(`INSERT INTO map_items (project, parent_id, idx, text) VALUES
    ('proj-a', NULL, 1, 'root a'), ('proj-a', 1, 1, 'child a'), ('proj-b', NULL, 1, 'root b')`);
  store.db.prepare('UPDATE threads SET map_item = 2 WHERE name IN (?, ?)').run('alpha', 'beta');
  // a reminder, one open one ended
  store.db.exec(`INSERT INTO thread_watches (thread, owner, waiting_for, fire_at, state, created_at)
    VALUES ('alpha', 'backend', 'watching', '2026-12-05T00:00:00Z', 'active', '2026-12-01T00:00:00Z')`);
  store.db.exec(`INSERT INTO thread_watches (thread, owner, waiting_for, fire_at, state, created_at, ended_at, ended_why)
    VALUES ('beta', 'backend', 'watched', '2026-12-01T00:00:00Z', 'stopped', '2026-11-30T00:00:00Z', '2026-12-01T01:00:00Z', 'unwatched')`);
  // two asks, one closed
  store.db.exec(`INSERT INTO thread_asks (thread, text, asked_by, asked_at, state) VALUES
    ('alpha', 'question one', 'backend', '2026-12-01T00:00:00Z', 'open'),
    ('alpha', 'question two', 'backend', '2026-12-01T01:00:00Z', 'closed')`);
}

// Copy the seeded database file into the other tree's fixture: same bytes in,
// WAL checkpointed so no -wal file is needed.
function cloneDb(store, targetPath) {
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  fs.copyFileSync(store.dbPath || '', targetPath);
}

async function getBody(server, token, route) {
  const port = server.address().port;
  const res = await fetch(`http://127.0.0.1:${port}${route}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, text: await res.text() };
}

test('retired whole reads return 400; supported views retain baseline rows and unchanged reads stay byte-identical', SKIP_WITHOUT_BASELINE, async (t) => {
  const BASELINE = baselineSrc(t);
  // seed one database file standalone, then boot BOTH servers over copies of
  // it: identical bytes in, so identical bytes out or the read changed.
  const seedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-seed-'));
  t.after(() => fs.rmSync(seedDir, { recursive: true, force: true }));
  const { open } = require(path.join(__dirname, '..', 'src/db.js'));
  const seedStore = open(path.join(seedDir, 'seed.db'));
  seedDatabase(seedStore);
  seedStore.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  seedStore.close();
  const bytes = fs.readFileSync(path.join(seedDir, 'seed.db'));

  const bootOverCopy = (root, label) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `legacy-${label}-`));
    const dbFile = path.join(dir, 'test.db');
    fs.writeFileSync(dbFile, bytes);
    return bootTree(t, root, { dbFile });
  };
  const cand = bootOverCopy(path.join(__dirname, '..'), 'cand');
  const base = bootOverCopy(BASELINE, 'base');
  await new Promise((r) => cand.server.listen(0, '127.0.0.1', r));
  await new Promise((r) => base.server.listen(0, '127.0.0.1', r));

  const routes = [
    '/api/threads',
    '/api/threads?space=all',
    '/api/threads?archived=all',
    '/api/threads?owner=backend',
    '/api/threads?project=proj-a',
    '/api/threads?kind=branch',
    '/api/threads?parent=beta',
    '/api/threads/alpha',
    '/api/threads/alpha?discussion=1',
    '/api/threads/alpha?log=1',
    '/api/asks',
    '/api/asks?state=closed',
    '/api/asks?thread=alpha',
    '/api/asks?project=proj-a',
    '/api/maps/proj-a',
    '/api/maps/proj-b',
    '/api/thread-watches',
  ];
  const get = async route => {
    const answer = await getBody(cand.server, cand.token, route);
    assert.equal(answer.status, 200, `${route}: ${answer.text}`);
    return JSON.parse(answer.text);
  };
  const pages = async (route, field) => {
    const rows = [];
    let cursor;
    do {
      const page = await get(`${route}${route.includes('?') ? '&' : '?'}limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      rows.push(...page[field]);
      cursor = page.nextCursor;
    } while (cursor);
    return rows;
  };
  const byName = rows => rows.toSorted((a, b) => a.name.localeCompare(b.name));
  for (const route of routes) {
    const [a, b] = await Promise.all([getBody(cand.server, cand.token, route), getBody(base.server, base.token, route)]);
    assert.equal(b.status, 200, route);
    const expected = JSON.parse(b.text);
    if (/^\/api\/threads(?:\?|$)/.test(route)) {
      assert.equal(a.status, 400, route);
      assert.equal(JSON.parse(a.text).code, 'list_needs_page');
      assert.deepEqual(byName(await pages(route, 'threads')), byName(expected), route);
    } else if (route === '/api/asks?state=closed') {
      assert.equal(a.status, 400);
      assert.equal(JSON.parse(a.text).code, 'list_needs_page');
      assert.deepEqual(await pages(route, 'asks'), expected.asks.toReversed());
    } else if (route === '/api/thread-watches') {
      assert.equal(a.status, 400);
      assert.equal(JSON.parse(a.text).code, 'watches_needs_view');
      const rows = [...await get(`${route}?open=1`), ...await pages(`${route}?ended=1`, 'watches')];
      assert.deepEqual(rows.toSorted((x, y) => x.id - y.id), expected.toSorted((x, y) => x.id - y.id));
    } else if (route.startsWith('/api/maps/')) {
      assert.equal(a.status, 400);
      assert.equal(JSON.parse(a.text).code, 'map_needs_view');
      assert.deepEqual((await get(`${route}?root=1`)).progress, expected.progress);
      const layers = [{ id: '', children: expected.items, threads: [] }];
      for (const node of layers) {
        const layer = await get(`${route}?parent=${node.id}`);
        assert.deepEqual(layer.items.map(item => ({ id: item.id, text: item.text, done: item.done })),
          node.children.map(item => ({ id: item.id, text: item.text, done: item.done })));
        assert.deepEqual(layer.threads.map(({ name, status, holder, progress }) => ({ name, status, holder, progress })), node.threads);
        layers.push(...node.children);
      }
    } else {
      assert.equal(a.status, b.status, route);
      assert.equal(a.text, b.text, route);
    }
  }
});

test('feature-map.md generates byte-identical markdown on the same database', SKIP_WITHOUT_BASELINE, async (t) => {
  const BASELINE = baselineSrc(t);
  const seedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-seed-'));
  t.after(() => fs.rmSync(seedDir, { recursive: true, force: true }));
  const { open: openCand } = require(path.join(__dirname, '..', 'src/db.js'));
  const seedStore = openCand(path.join(seedDir, 'seed.db'));
  seedDatabase(seedStore);
  const cand = { ctx: { store: seedStore }, dir: seedDir };
  // one more mainline hanging on the map, plus one hanging but ARCHIVED
  // (which both versions must exclude), plus another project's mainline
  // pointing at proj-a's item through no door — progress must match anyway
  const extra = (name, opts) => {
    cand.ctx.store.thread.create.run(name, 'backend', opts.status || 'building', 'public', 'main', '', '', null, 'proj-a', '', opts.map ?? null, '');
    if (opts.archived) cand.ctx.store.db.prepare("UPDATE threads SET archived_at = '2026-01-02' WHERE name = ?").run(name);
  };
  extra('on-map-one', { map: 2 });
  extra('on-map-archived', { map: 2, archived: true });
  extra('other-project-hanging', { map: 2, status: 'done' });
  cand.ctx.store.db.prepare("UPDATE threads SET project = 'proj-b' WHERE name = 'other-project-hanging'").run();
  cand.ctx.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  cand.ctx.store.close();

  for (const [label, root] of [['candidate', path.join(__dirname, '..')], ['baseline', BASELINE]]) {
    const { open } = require(path.join(root, 'src/db.js'));
    const { createFeatureMapDocument } = require(path.join(root, 'src/lib/feature-map-document.js'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `fm-${label}-`));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbFile = path.join(dir, 'x.db');
    fs.copyFileSync(path.join(seedDir, 'seed.db'), dbFile);
    const store = open(dbFile);
    const projectDir = path.join(dir, 'proj');
    fs.mkdirSync(projectDir, { recursive: true });
    const registry = {
      records: () => [{ id: 'proj-a', name: 'A', folder: 'proj' }],
      find: (id) => (id === 'proj-a' ? { id: 'proj-a', name: 'A', folder: 'proj' } : null),
    };
    const documents = { projectDirectory: () => projectDir };
    const doc = createFeatureMapDocument({ store, registry, documents, isCancelClose: () => false });
    const out = doc.generate('proj');
    assert.equal(out.written, true, `${label}: written — ${JSON.stringify(out.error ? String(out.error.message || out.error) : out.reason)}`);
    const bytes = fs.readFileSync(path.join(projectDir, 'feature-map.md'), 'utf8');
    if (!global.__fmBytes) global.__fmBytes = bytes;
    else assert.equal(bytes, global.__fmBytes, 'feature-map.md must be byte-identical across baseline and candidate');
    store.close();
  }
  delete global.__fmBytes;
});
