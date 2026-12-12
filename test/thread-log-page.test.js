'use strict';

// test/thread-log-page.test.js — the thread list stops carrying logs, the
// detail carries one page, and the pages walk back without a gap.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { boot, CREW, TOKEN } = require('./routes-helpers.cjs');
const { encodeCursor } = require('../src/lib/list-page');
const { open } = require('../src/db');
const { DatabaseSync } = require('node:sqlite');
const { createSideThreads } = require('../src/lib/side-threads');
const { boot: bootHome } = require('./home-data-fixture.cjs');
const HomeConnection = require('../src/lib/HomeConnection');

const LOG_LINES = 200;
const THREADS = 500;

function mkThread(store, name, { status = 'building', kind = 'main', parent = '' } = {}) {
  store.thread.create.run(name, 'backend', status, 'public', kind, '', '', null, '', parent, null, '');
}

function fillLog(store, name, count, from = 1) {
  const insert = store.db.prepare(
    "INSERT INTO thread_log (thread_name, who, what, phase) VALUES (?, 'w', ?, 'building')",
  );
  for (let i = from; i < from + count; i += 1) insert.run(name, `line ${i}`);
}

function countingLog(store) {
  const counts = { all: 0, get: 0, run: 0 };
  const originals = { ...store.threadLog };
  for (const [key, statement] of Object.entries(originals)) {
    store.threadLog[key] = {
      all: (...args) => { counts.all += 1; return statement.all(...args); },
      get: (...args) => { counts.get += 1; return statement.get(...args); },
      run: (...args) => { counts.run += 1; return statement.run(...args); },
    };
  }
  return counts;
}

test('a list request reads no thread_log and finds branches by parent, not by scanning every line', async (t) => {
  const { call, ctx } = await boot(t, CREW);
  const store = ctx.store;
  store.transaction(() => {
    for (let i = 0; i < THREADS; i += 1) {
      const name = `line-${String(i).padStart(3, '0')}`;
      const main = i % 2 === 0;
      mkThread(store, name, { kind: main ? 'main' : 'branch', parent: main ? '' : 'line-000' });
      fillLog(store, name, LOG_LINES);
    }
  })();

  const reads = countingLog(store);
  const scans = { all: 0, byParent: 0 };
  const { all, byParent } = store.thread;
  store.thread.all = { all: (...args) => { scans.all += 1; return all.all(...args); } };
  store.thread.byParent = { all: (...args) => { scans.byParent += 1; return byParent.all(...args); } };

  const whole = await call('GET', '/api/threads');
  assert.equal(whole.status, 400);
  assert.equal(whole.body.code, 'list_needs_page');
  const rows = [];
  let cursor;
  do {
    const listed = await call('GET', `/api/threads?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    assert.equal(listed.status, 200);
    rows.push(...listed.body.threads);
    cursor = listed.body.nextCursor;
  } while (cursor);
  assert.equal(rows.length, THREADS);
  assert.deepEqual(reads, { all: 0, get: 0, run: 0 }, 'one list request reads zero thread_log lines');
  assert.equal(scans.all, 0, 'paged lists no longer use the full-table statement');
  assert.equal(scans.byParent, 0, 'the list asks for no branch lists at all');

  const row = rows.find((item) => item.name === 'line-000');
  for (const field of ['log', 'plan', 'branches', 'orders', 'asks', 'discussion_log_count']) {
    assert.equal(Object.hasOwn(row, field), false, `list row carries no ${field}`);
  }
  for (const field of ['progress', 'archived', 'goal_head', 'map_item', 'holder', 'design_doc', 'settled', 'kind', 'parent']) {
    assert.equal(Object.hasOwn(row, field), true, `list row keeps ${field}`);
  }

  // The detail still finds branches, and it asks by parent instead of scanning
  // every thread per main line.
  scans.all = 0; scans.byParent = 0;
  const detail = await call('GET', '/api/threads/line-000');
  assert.equal(detail.status, 200);
  assert.equal(detail.body.branches.length, THREADS / 2, 'every unarchived branch of this main line');
  assert.equal(scans.byParent, 1, 'one parent query for this main thread');
  assert.equal(scans.all, 0, 'the detail does not scan the whole thread table');
});

test('the detail returns the newest 50 with log_count and a cursor that walks back without gaps or repeats', async (t) => {
  const { call, ctx } = await boot(t, CREW);
  mkThread(ctx.store, 'walk');
  fillLog(ctx.store, 'walk', 120);
  const expected = Array.from({ length: 120 }, (_, i) => `line ${i + 1}`);

  const first = await call('GET', '/api/threads/walk');
  assert.equal(first.status, 200);
  assert.equal(first.body.log_count, 120);
  assert.deepEqual(first.body.log.map((line) => line.what), expected.slice(70));
  assert.ok(first.body.log.every((line) => Number.isInteger(line.id)), 'every line carries its id');
  assert.ok(first.body.log_cursor, 'there are older lines, so there is a cursor');

  const collected = [...first.body.log];
  let cursor = first.body.log_cursor, rounds = 0;
  while (cursor) {
    rounds += 1;
    const next = await call('GET', `/api/threads/walk?log_cursor=${encodeURIComponent(cursor)}`);
    assert.equal(next.status, 200);
    assert.equal(next.body.log_count, 120);
    collected.unshift(...next.body.log);
    cursor = next.body.log_cursor;
  }
  assert.equal(rounds, 2);
  assert.deepEqual(collected.map((line) => line.what), expected);
  assert.equal(new Set(collected.map((line) => line.id)).size, 120, 'no line is served twice');
});

test('a bad cursor, another thread\'s cursor, another phase\'s cursor and a hand-made one are all refused', async (t) => {
  const { call, ctx } = await boot(t, CREW);
  mkThread(ctx.store, 'mine');
  mkThread(ctx.store, 'theirs');
  fillLog(ctx.store, 'mine', 60);
  fillLog(ctx.store, 'theirs', 60);
  const refused = async (query) => {
    const result = await call('GET', `/api/threads/mine${query}`);
    assert.equal(result.status, 400);
    assert.deepEqual(result.body, { code: 'invalid_cursor' });
  };
  await refused('?log_cursor=not-a-cursor!');
  const theirs = (await call('GET', '/api/threads/theirs')).body.log_cursor;
  assert.ok(theirs);
  await refused(`?log_cursor=${encodeURIComponent(theirs)}`);
  await refused(`?log_cursor=${encodeURIComponent(encodeCursor({ thread: 'mine', phase: 'current', before: 0 }))}`);
  await refused(`?log_cursor=${encodeURIComponent(encodeCursor({ thread: 'mine', phase: 'current', before: '9' }))}`);
  const mine = (await call('GET', '/api/threads/mine')).body.log_cursor;
  assert.ok(mine);
  ctx.store.db.prepare("UPDATE threads SET status = 'discussing' WHERE name = 'mine'").run();
  await refused(`?log_cursor=${encodeURIComponent(mine)}`);
});

test('a database without the phase column still pages the whole log', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thread-log-legacy-'));
  const dbPath = path.join(dir, 'legacy.db');
  const first = open(dbPath);
  mkThread(first, 'old-line');
  fillLog(first, 'old-line', 120);
  first.close();
  // A database the old backend left behind: the threads table is new, the log
  // table has no phase. open() keeps it — the readers fall back to the old shape.
  const raw = new DatabaseSync(dbPath);
  raw.exec(`PRAGMA foreign_keys = OFF;
    ALTER TABLE thread_log RENAME TO thread_log_new;
    CREATE TABLE thread_log (
      id INTEGER PRIMARY KEY,
      thread_name TEXT NOT NULL REFERENCES threads(name) ON DELETE CASCADE,
      at DATETIME DEFAULT (datetime('now')),
      who TEXT NOT NULL CHECK (length(trim(who)) > 0),
      what TEXT NOT NULL CHECK (length(trim(what)) > 0));
    INSERT INTO thread_log (id, thread_name, at, who, what)
      SELECT id, thread_name, at, who, what FROM thread_log_new;
    DROP TABLE thread_log_new;
    PRAGMA foreign_keys = ON;`);
  raw.close();

  const { call } = await boot(t, CREW, { dbPath });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const firstPage = await call('GET', '/api/threads/old-line');
  assert.equal(firstPage.status, 200);
  assert.equal(firstPage.body.log_count, 120);
  assert.deepEqual(firstPage.body.log.map((line) => line.what), Array.from({ length: 50 }, (_, i) => `line ${i + 71}`));
  let cursor = firstPage.body.log_cursor, seen = firstPage.body.log.length;
  while (cursor) {
    const next = await call('GET', `/api/threads/old-line?log_cursor=${encodeURIComponent(cursor)}`);
    assert.equal(next.status, 200);
    seen += next.body.log.length;
    cursor = next.body.log_cursor;
  }
  assert.equal(seen, 120, 'the old shape pages to the end');
});

test('both home protocols carry the supported log cursor', async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.method + ' ' + req.url);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      name: '主线 · 一', owner: 'fixture-mouse', status: 'building', space: 'public', kind: 'main',
      parent: '', map_item: 7, holder: '', design_doc: '', settled: '', plan: [], log: [], log_cursor: null,
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const { call } = await bootHome(t, { home: { url, kind: 'mousecrew' } });
  const name = encodeURIComponent('主线 · 一');
  const forwarded = await call('GET', `/api/threads/${name}?log_cursor=abc`);
  assert.equal(forwarded.status, 200, JSON.stringify(forwarded.body));
  assert.equal(forwarded.body.log_cursor, null);
  assert.ok(seen.includes(`GET /api/threads/${name}?log_cursor=abc`),
    'a mousecrew home is asked for the page before the cursor');

  const tokenFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'home-cursor-')), 'token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'home-cursor-fixture-token' }), { mode: 0o600 });
  const signal = new AbortController().signal;
  const plain = new HomeConnection({ tokenFile, timeoutMs: 500 });
  const external = await plain.get(url, `/api/threads/${name}?paged=1&log_cursor=abc`, signal);
  assert.equal(external.log_cursor, null);
  assert.ok(seen.includes(`GET /api/threads/${name}?paged=1&log_cursor=abc`),
    'a server-shaped home receives paged together with the cursor');
});

test('the collect read walks the cursor to the end so no tagged line is lost', async () => {
  const base = `/api/threads/${encodeURIComponent('线')}?discussion=1`;
  const pages = {
    [base]: { name: '线', log: [{ id: 3, what: '【经验】third' }, { id: 4, what: 'x' }], log_cursor: 'page-2' },
    [`${base}&log_cursor=page-2`]: { name: '线', log: [{ id: 1, what: '【经验】first' }, { id: 2, what: 'y' }], log_cursor: null },
  };
  const requested = [];
  const homeBridge = {
    threadProtocol: {},
    requestData: async (method, requestPath) => { requested.push(requestPath); return pages[requestPath]; },
  };
  const sides = createSideThreads({ store: null, homeBridge });
  const row = await sides.getThreadWithDiscussion('线');
  assert.deepEqual(requested, [base, `${base}&log_cursor=page-2`]);
  assert.deepEqual(row.log.map((line) => line.what), ['【经验】first', 'y', '【经验】third', 'x'],
    'older pages land above the newest one');
});
test('the branch lookup is an index search on parent, not a scan of every thread', async (t) => {
  const { ctx } = await boot(t, CREW);
  const plan = (sql, params = []) => ctx.store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...params).map((row) => row.detail).join(' ');
  const branches = plan(ctx.store.thread.byParent.sourceSQL, ['line-000']);
  assert.match(branches, /USING INDEX idx_threads_parent/, 'the by-parent statement searches the parent index');
  assert.doesNotMatch(branches, /SCAN threads/, 'and never reads the whole thread table');
  const scan = plan('SELECT * FROM threads WHERE holder = ?', ['someone']);
  assert.match(scan, /SCAN threads/, 'the same check does see a full scan when there is one');
});
