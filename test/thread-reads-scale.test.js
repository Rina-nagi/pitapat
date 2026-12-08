'use strict';

// test/thread-reads-scale.test.js — the reads' scale measurements:
// the same SQL the production reads prepare, EXPLAIN QUERY PLAN
// walking an index, and a probe_rows() counter injected into the WHERE proving
// the rows actually examined track the page size instead of the table. The
// control comes first: without the paging indexes the count must grow with the
// database, otherwise the measurement itself is broken.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { open } = require('../src/db');
const { createThreadReads } = require('../src/lib/thread-reads');
const { createThreadAsks } = require('../src/lib/thread-asks');
const { isCancelClose } = require('../src/lib/order-state-machine');

// One production database purely as the DDL donor: tables and indexes copied
// verbatim into the measurement databases, never re-typed in the test.
function ddlDonor(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thread-reads-scale-'));
  let store = null;
  // Windows refuses to delete a database file that is still open (EBUSY)
  t.after(() => {
    store?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  store = open(path.join(dir, 'donor.db'));
  // thread_asks / map_items / thread_watches create their own schema on first use
  createThreadAsks({ store, hold: { pauseOrder: () => ({ ok: true }), resumeOrder: () => ({ ok: true }) },
    roster: () => [], mainAgent: { resolve: () => ({}) }, identity: {} });
  require('../src/lib/map-items').createMapItemsStore({ store, config: { records: () => [] } });
  require('../src/lib/thread-watch-store').createThreadWatchStore({ store });
  return store;
}

function ddlFor(store, names) {
  const rows = store.db.prepare(
    `SELECT name, sql FROM sqlite_master WHERE (type = 'table' OR type = 'index')
     AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%'`).all();
  return rows.filter((r) => names.some((n) => r.sql.includes(n))).map((r) => r.sql);
}

const THREAD_TABLES = ['threads', 'thread_plan', 'thread_log'];
const THREAD_INDEXES = ['idx_threads_space_archived_page', 'idx_threads_space_owner_archived_page',
  'idx_threads_space_mapped_archived_page', 'idx_threads_space_mapped_owner_archived_page',
  'idx_threads_project_archived_page', 'idx_threads_parent_archived_page', 'idx_threads_map_item',
  'idx_threads_counts', 'idx_thread_log_phase'];

function scaleDb(ddl, { indexes = true } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = OFF');
  const wanted = ddl.filter((sql) => {
    const isIndex = sql.startsWith('CREATE INDEX') || sql.startsWith('CREATE UNIQUE INDEX');
    return indexes || !THREAD_INDEXES.some((n) => sql.includes(n));
  });
  db.exec(wanted.join(';\n'));
  let examined = 0;
  db.function('probe_rows', () => { examined += 1; return 1; });
  return { db, count: () => examined };
}

function instrument(sql) {
  const injected = sql.replace(/\bWHERE\b/g, 'WHERE probe_rows() AND');
  assert.notEqual(injected, sql, 'probe must land inside the statement');
  return injected;
}

const STMTS = new WeakMap();
function insertThread(db, i, { space = 'public', kind = 'main', status = 'building',
  project = 'proj-a', parent = '', owner = 'mouse-a', mapped = false, archived = false, updated } = {}) {
  if (!STMTS.has(db)) {
    STMTS.set(db, db.prepare(`INSERT INTO threads (name, owner, status, space, kind, goal, next, blocked_by,
      needs_human, snapshot, design_doc, settled, prev, project, parent, map_item, holder, archived_at, updated_at)
    VALUES (?, ?, ?, ?, ?, '', '', '', '', '', '', '', NULL, ?, ?, ?, '', ?, ?)`));
  }
  STMTS.get(db).run(`line-${String(i).padStart(6, '0')}`, owner, status, space, kind,
    project, parent, mapped ? 1 : null,
    archived ? '2026-01-01 00:00:00' : null,
    updated || new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString().slice(0, 19).replace('T', ' '));
}
// Bulk seeding in one transaction: 20,000 individual commits are minutes.
function seedThreads(db, count, optsOf) {
  db.exec('BEGIN');
  try {
    for (let i = 0; i < count; i += 1) insertThread(db, i, optsOf ? optsOf(i) : {});
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

// A production reads instance speaking to an arbitrary measurement database:
// createThreadReads only ever touches store.db and store.threadsMigrationFailed.
function readsOn(db) {
  return createThreadReads({ store: { db, threadsMigrationFailed: false }, isCancelClose, askFlow: null });
}

function examinePage(db, sql, params) {
  db.prepare(instrument(sql)).all(...params);
}

test('thread paging: index walked, examined rows track the page across 200 / 2,000 / 20,000', (t) => {
  const donor = ddlDonor(t);
  const ddl = ddlFor(donor, [...THREAD_TABLES, ...THREAD_INDEXES]);

  // control first: no paging indexes ⇒ examined must grow with the database
  for (const size of [200, 2000]) {
    const { db, count } = scaleDb(ddl, { indexes: false });
    seedThreads(db, size);
    const reads = readsOn(db);
    const q = reads.sqlForPage({ status: 'building', limit: '50' });
    examinePage(db, q.sql, q.params);
    if (size === 200) global.__c200 = count(); else {
      assert.ok(count() > global.__c200 * 2, `对照（没索引）要涨：200 库 ${global.__c200} 行、2000 库 ${count()} 行——不涨量法就是坏的`);
    }
    db.close();
  }
  delete global.__c200;

  const cases = [
    ['status=building', { status: 'building' }, {}],
    ['kind+两种状态', { kind: 'main', status: 'building,discussing' }, {}],
    // skew one: the newest slice is all branches — a kind=main read must not scan them
    ['project+kind+done+mapped · 最新全是 branch', { project: 'proj-a', kind: 'main', status: 'done', mapped: '1' }, { skewNewest: 'branch' }],
    // skew two: the newest slice is all unmapped — mapped=1 must not scan them
    ['project+kind+done+mapped · 最新全没挂图', { project: 'proj-a', kind: 'main', status: 'done', mapped: '1' }, { skewNewest: 'unmapped' }],
    ['mapped=1 · 最新全没挂图', { mapped: '1' }, { skewNewest: 'unmapped' }],
    ['mapped=0 · 最新全已挂图', { mapped: '0' }, { skewNewest: 'mapped' }],
    ['mapped=1+两个 owner · 最新全没挂图', { mapped: '1', owner: ['mouse-a', 'mouse-b'] }, { skewNewest: 'unmapped' }],
    ['parent+branch', { parent: 'line-000000', kind: 'branch' }, { parentRows: true }],
    ['两个 owner · 最新全是别的 owner', { owner: ['mouse-a', 'mouse-b'] }, { skewNewest: 'other-owner' }],
    ['space=private', { space: 'private' }, { privateRows: true }],
    ['kind=main · 最新全是 branch', { kind: 'main' }, { skewNewest: 'branch' }],
    ['没做完的两种状态', { status: 'discussing,building' }, {}],
    ['一个 owner · 最新全是别的 owner', { owner: 'mouse-a' }, { skewNewest: 'other-owner' }],
  ];

  for (const [label, filters, shape] of cases) {
    const counts = [];
    for (const size of [200, 2000, 20000]) {
      const { db, count } = scaleDb(ddl);
      if (shape.parentRows) {
        seedThreads(db, size, (i) => {
          if (i === 0) return { status: 'building' };
          // one branch per hundred, newest branches sparse and old — a slice
          // of non-matching rows sits at the newest end
          const isTargetBranch = i % 100 === 0 && i < size - 100;
          return {
            kind: isTargetBranch ? 'branch' : 'main',
            parent: isTargetBranch ? 'line-000000' : '',
            status: isTargetBranch ? 'building' : 'done',
          };
        });
      } else if (shape.privateRows) {
        seedThreads(db, size, (i) => ({
          space: i % 4 === 0 ? 'private' : 'public',
          kind: i % 4 === 0 ? '' : 'main',
          status: i % 4 === 0 ? 'doing' : 'building',
          owner: 'mouse-a',
        }));
      } else {
        const newestSlice = Math.floor(size * 0.4);
        seedThreads(db, size, (i) => {
          const newest = i >= size - newestSlice;
          const opts = {};
          if (shape.skewNewest === 'branch') {
            opts.kind = newest ? 'branch' : (i % 2 ? 'branch' : 'main');
            opts.parent = opts.kind === 'branch' ? 'line-000000' : '';
            opts.status = 'done';
            opts.mapped = !newest && i % 2 === 0;
          } else if (['unmapped', 'mapped'].includes(shape.skewNewest)) {
            opts.kind = 'main';
            opts.status = 'done';
            const mapped = !newest && i % 5 === 0;
            opts.mapped = shape.skewNewest === 'unmapped' ? mapped : !mapped;
          } else if (shape.skewNewest === 'other-owner') {
            opts.owner = newest ? 'mouse-c' : ['mouse-a', 'mouse-b', 'mouse-c'][i % 3];
          } else {
            opts.status = i % 3 === 0 ? 'building' : (i % 3 === 1 ? 'discussing' : 'done');
          }
          return opts;
        });
      }
      const reads = readsOn(db);
      const visibility = { privateMode: 'all' };
      const q = reads.sqlForPage({ ...filters, space: filters.space || 'public', archived: undefined, limit: '50', visibility });
      assert.ok(q, `${label}: 该有 SQL（${size}）`);
      // the query plan of every branch enters through an index, never a scan
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.params)
        .map((r) => r.detail).join(' | ');
      assert.match(plan, /USING (COVERING )?INDEX/, `${label} 在 ${size} 行的库里要走索引：${plan}`);
      assert.doesNotMatch(plan, /^SCAN threads/m, `${label} 不扫整表：${plan}`);
      examinePage(db, q.sql, q.params);
      counts.push(count());
      db.close();
    }
    // branches × (limit+1) is the honest ceiling: constant in the database size
    const reads = readsOn(scaleDb(ddl).db);
    const q200 = reads.sqlForPage({ ...cases.find((c) => c[0] === label)[1], space: 'public', limit: '50', visibility: { privateMode: 'all' } });
    const branches = (q200.sql.match(/UNION ALL/g) || []).length + 1;
    const ceiling = branches * 51 + 20;
    t.diagnostic(`${label}：200/${counts[0]}、2000/${counts[1]}、20000/${counts[2]}，上限 ${ceiling}`);
    assert.ok(counts.every((n) => n <= ceiling), `${label}：三档读量 ${counts.join('/')}，上限 ${ceiling}（branches×(limit+1)）`);
    assert.ok(counts[2] <= Math.max(counts[0] * 2, ceiling), `${label}：不随库涨（200/${counts[0]}、2000/${counts[1]}、20000/${counts[2]}）`);
  }

  // continuation page: tuple compare enters the index too (C-006's shape)
  {
    const { db, count } = scaleDb(ddl);
    seedThreads(db, 20000, () => ({ status: 'building' }));
    const reads = readsOn(db);
    const q = reads.sqlForPage({ status: 'building', limit: '50',
      after: { u: '2026-01-01 00:01:00', t: 'line-000100' }, visibility: { privateMode: 'all' } });
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.params).map((r) => r.detail).join(' | ');
    assert.doesNotMatch(plan, /^SCAN threads/m, `续页不扫整表：${plan}`);
    examinePage(db, q.sql, q.params);
    assert.ok(count() <= 51 + 20, `续页在 20000 行的库里查了 ${count()} 行（上限 limit+1 加个位数）`);
    db.close();
  }

  // counts: covering index only
  {
    const { db } = scaleDb(ddl);
    seedThreads(db, 2000);
    const reads = readsOn(db);
    // the production statement itself, EXPLAINed: it must be a covering index scan
    const built = reads.sqlForCounts({ space: 'public', visibility: { privateMode: 'all' } });
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${built.sql}`).all(...built.params).map((r) => r.detail).join(' | ');
    assert.match(plan, /USING COVERING INDEX idx_threads_counts/, `计数走覆盖索引：${plan}`);
    db.close();
  }

  // by-name: primary-key lookup, examined ≈ names asked
  {
    const { db, count } = scaleDb(ddl);
    seedThreads(db, 20000);
    const names = Array.from({ length: 50 }, (_, i) => `line-${String(i * 300).padStart(6, '0')}`);
    const json = JSON.stringify(names);
    const sql = `SELECT * FROM threads WHERE name IN (SELECT value FROM json_each(?)) AND probe_rows()`;
    db.prepare(sql).all(json);
    assert.ok(count() <= 50 + 20, `按名字 50 个在 20000 行的库里查了 ${count()} 行`);
    db.close();
  }
});

test('archived thread paging: first and continuation pages stay bounded for every index family', (t) => {
  const ddl = ddlFor(ddlDonor(t), [...THREAD_TABLES, ...THREAD_INDEXES]);
  const control = [];
  for (const size of [200, 2000]) {
    const { db, count } = scaleDb(ddl, { indexes: false });
    seedThreads(db, size, () => ({ mapped: true, archived: true }));
    const q = readsOn(db).sqlForPage({ archived: 'all', kind: 'main', status: 'building', mapped: '1', limit: '2' });
    examinePage(db, q.sql, q.params);
    control.push(count());
    db.close();
  }
  assert.ok(control[1] > control[0] * 2, `含归档无索引正对照须涨：${control}`);
  t.diagnostic(`含归档无索引正对照：${control}`);
  const cases = [
    ['space', { kind: 'main', status: 'building' }],
    ['space+owner', { kind: 'main', status: 'building', owner: ['mouse-a', 'mouse-b'] }],
    ['space+mapped', { kind: 'main', status: 'building', mapped: '1' }],
    ['space+mapped+owner', { kind: 'main', status: 'building', mapped: '0', owner: ['mouse-a', 'mouse-b'] }],
    ['project', { project: 'proj-a', kind: 'main', status: 'building', mapped: '1' }],
    ['parent', { parent: 'line-000000', kind: 'branch', status: 'building' }],
    ['private+visibility owner', { space: 'private', status: 'doing' }],
  ];
  for (const [label, filters] of cases) {
    for (const newestArchived of [false, true]) {
      for (const size of [200, 2000, 20000]) {
        const { db, count } = scaleDb(ddl);
        seedThreads(db, size, (i) => ({
          space: filters.space || 'public', kind: filters.parent && i ? 'branch' : filters.space ? '' : 'main',
          status: filters.space ? 'doing' : 'building', parent: i ? filters.parent || '' : '',
          owner: i % 4 ? 'mouse-a' : 'mouse-b', mapped: i % 2 === 0,
          archived: i >= size * 0.6 ? newestArchived : !newestArchived,
        }));
        const reads = readsOn(db);
        const visibility = { privateMode: 'owner', owner: 'mouse-a' };
        for (const archived of [undefined, 'all']) {
          for (const limit of ['2', '50']) {
            const take = Number(limit);
            const args = { ...filters, archived, limit, visibility };
            const expected = reads.filterRows(db.prepare('SELECT * FROM threads ORDER BY updated_at DESC, name DESC').all(), args);
            const first = reads.listThreadsPage(args);
            assert.deepEqual(first.threads.map((r) => r.name), expected.slice(0, take).map((r) => r.name));
            if (first.nextCursor) {
              const next = reads.listThreadsPage({ ...args, cursor: first.nextCursor });
              assert.deepEqual(next.threads.map((r) => r.name), expected.slice(take, take * 2).map((r) => r.name));
            } else assert.ok(expected.length <= take);
            const pivot = expected[Math.floor(expected.length / 2)];
            for (const after of [null, { u: pivot.updated_at, t: pivot.name }]) {
              const q = reads.sqlForPage({ ...args, after });
              const plan = db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.params).map((r) => r.detail).join(' | ');
              assert.match(plan, /USING (COVERING )?INDEX/);
              const before = count();
              const got = db.prepare(instrument(q.sql)).all(...q.params);
              const examined = count() - before;
              const branches = (q.sql.match(/UNION ALL/g) || []).length + 1;
              const ceiling = branches * (take + 1) + 20;
              t.diagnostic(`${label}/${newestArchived ? '新全归档' : '新全未归档'}/${archived || 'active'}/${size}/${limit}/${after ? '续' : '首'}：检查 ${examined}，上限 ${ceiling}`);
              assert.ok(examined <= ceiling, `${label}/${archived}/${size} 检查了 ${examined}`);
              const rest = after ? expected.filter((r) => r.updated_at < after.u || (r.updated_at === after.u && r.name < after.t)) : expected;
              assert.deepEqual(got.map((r) => r.name), rest.slice(0, take + 1).map((r) => r.name));
            }
          }
        }
        db.close();
      }
    }
  }
});

test('discussion log paging: three scales, first and third page stay flat', (t) => {
  const donor = ddlDonor(t);
  const ddl = ddlFor(donor, [...THREAD_TABLES, ...THREAD_INDEXES]);
  // production statement text, never copied in the test: the lazy wrapper
  // carries the sql it prepares (db-store.js exposes it for exactly this)
  const prodLatest = donor.threadLog.discussionLatest.sql;
  const prodBefore = donor.threadLog.discussionBefore.sql;
  assert.ok(prodLatest.includes("phase = 'discussing'") && prodBefore.includes('id < ?'),
    'production statements name the phase and the cursor');
  const counts = { first: [], third: [] };
  for (const lines of [50, 500, 5000]) {
    const { db, count } = scaleDb(ddl);
    insertThread(db, 0, { status: 'building' });
    // the discussion period sits at the EARLIEST ids, everything after it is
    // the current phase — the skew that makes a scan expensive
    const ins = db.prepare('INSERT INTO thread_log (thread_name, who, what, phase) VALUES (?, ?, ?, ?)');
    for (let i = 1; i <= lines; i += 1) ins.run('line-000000', 'w', `discuss ${i}`, 'discussing');
    for (let i = 1; i <= lines * 5; i += 1) ins.run('line-000000', 'w', `build ${i}`, 'building');
    for (const [sql, params, key] of [
      [prodLatest, ['line-000000', 50], 'first'],
      [prodBefore, ['line-000000', lines - 99, 50], 'third'],
    ]) {
      const before = count();
      db.prepare(instrument(sql)).all(...params);
      counts[key].push(count() - before);
    }
    db.close();
  }
  assert.ok(counts.first[2] <= counts.first[0] * 2 + 60, `第一页不随行数涨：50 行 ${counts.first[0]}、500 行 ${counts.first[1]}、5000 行 ${counts.first[2]}`);
  assert.ok(counts.third[2] <= counts.third[0] * 2 + 60, `第三页不随行数涨：${counts.third.join('/')}`);
});

test('asks state=closed paging and watches ended paging stay flat at 100 / 1,000 / 10,000', (t) => {
  const donor = ddlDonor(t);
  const ddl = ddlFor(donor, [...THREAD_TABLES, ...THREAD_INDEXES, 'thread_asks', 'idx_thread_asks_state', 'thread_watches', 'idx_thread_watches_ended']);

  const askCounts = [];
  for (const size of [100, 1000, 10000]) {
    const { db, count } = scaleDb(ddl);
    insertThread(db, 0);
    const ins = db.prepare(`INSERT INTO thread_asks (thread, text, asked_by, asked_at, state) VALUES ('line-000000', ?, 'w', ?, ?)`);
    for (let i = 0; i < size; i += 1) {
      ins.run(`q${i}`, `2026-01-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`, i % 5 === 0 ? 'closed' : 'open');
    }
    // production shape: one branch per state over the (state, asked_at, id) index
    const sql = `SELECT * FROM (SELECT a.*, t.project AS t_project, t.space AS t_space, t.archived_at AS t_archived FROM thread_asks a JOIN threads t ON t.name = a.thread WHERE a.state = ? AND t.archived_at IS NULL AND probe_rows() ORDER BY a.asked_at DESC, a.id DESC LIMIT ?)`;
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('closed', 3).map((r) => r.detail).join(' | ');
    assert.match(plan, /idx_thread_asks_state/, `问话按页走状态索引：${plan}`);
    db.prepare(sql).all('closed', 3);
    askCounts.push(count());
    db.close();
  }
  assert.ok(askCounts[2] <= askCounts[0] * 2 + 20, `问话 state=closed 翻页不随库涨：${askCounts.join('/')}`);

  const watchCounts = [];
  for (const size of [100, 1000, 10000]) {
    const { db, count } = scaleDb(ddl);
    insertThread(db, 0);
    const ins = db.prepare(`INSERT INTO thread_watches (thread, owner, waiting_for, fire_at, state, created_at, ended_at, ended_why)
      VALUES (?, 'mouse', 'x', '2026-12-05', ?, '2026-12-01', ?, 'unwatched')`);
    for (let i = 0; i < size; i += 1) {
      ins.run(`w-${i}`, i % 4 === 0 ? 'stopped' : 'active', i % 4 === 0 ? `2026-12-01 00:${String(i % 60).padStart(2, '0')}` : null);
    }
    const sql = `SELECT * FROM thread_watches WHERE state IN ('done','stopped') AND probe_rows() ORDER BY ended_at DESC, id DESC LIMIT ?`;
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(3).map((r) => r.detail).join(' | ');
    assert.match(plan, /idx_thread_watches_ended/, `盯梢结束的翻页走索引：${plan}`);
    db.prepare(sql).all(3);
    watchCounts.push(count());
    db.close();
  }
  assert.ok(watchCounts[2] <= watchCounts[0] * 2 + 20, `盯梢 ended=1 翻页不随库涨：${watchCounts.join('/')}`);
});

test('map mainlines join: rows examined track this project, not the thread table', (t) => {
  const donor = ddlDonor(t);
  const ddl = ddlFor(donor, [...THREAD_TABLES, ...THREAD_INDEXES, 'map_items', 'idx_map_items_project']);
  for (const size of [200, 20000]) {
    const { db, count } = scaleDb(ddl);
    // one small map for proj-a; the thread table fills with OTHER projects' lines
    db.prepare(`INSERT INTO map_items (project, parent_id, idx, text) VALUES ('proj-a', NULL, 1, 'root')`).run();
    for (let i = 0; i < size; i += 1) {
      insertThread(db, i, { project: 'other-proj', kind: 'main', mapped: false });
    }
    // three mainlines hang on proj-a's item
    for (const i of [0, 1, 2]) {
      db.prepare(`UPDATE threads SET project = 'proj-a', map_item = 1 WHERE name = ?`).run(`line-${String(i).padStart(6, '0')}`);
    }
    const sql = `SELECT t.* FROM map_items m JOIN threads t ON t.map_item = m.id
      WHERE m.project = ? AND +t.project = ? AND +t.kind = 'main' AND t.archived_at IS NULL AND probe_rows()
      ORDER BY t.updated_at DESC, t.name DESC`;
    db.prepare(sql).all('proj-a', 'proj-a');
    assert.ok(count() <= 10, `地图 parent= 在 ${size} 条线的库里查了 ${count()} 行（只跟这个项目的项走）`);
    db.close();
  }
});
