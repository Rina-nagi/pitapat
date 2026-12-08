'use strict';

// A paged walk equals what the old whole
// read filtered, no empty page ever carries a nextCursor, the new indexes
// answer unfiltered/open pages and thread reads, and the gate rejects
// unbounded list reads. The old whole-read rules are reconstructed in the
// fixture itself — the contract pins the behavior, not the deleted code.

const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, normalizeAgent } = require('./routes-helpers.cjs');
const { TERMINAL_STATES } = require('../src/lib/order-state-machine');
const { decodeCursor } = require('../src/lib/list-page');

const MICE = ['mouse-a', 'mouse-b', 'mouse-alias'];
const STATUSES = ['draft', 'assigned', 'in_progress', 'submitted', 'closed'];

function seed(ctx, count) {
  const insert = ctx.store.order.create;
  const setExtra = ctx.store.db.prepare('UPDATE work_orders SET thread = ?, created_at = ?, project_id = ? WHERE id = ?');
  const ids = [];
  for (let index = 0; index < count; index += 1) {
    const id = `APP-${String(index + 1).padStart(4, '0')}`;
    // mouse-alias is the same mouse as mouse-a on the roster: a third of that
    // mouse's orders is stored under its other name.
    const mouse = MICE[index % 3];
    insert.run({
      id, project_id: null, title: `单 ${index}`, description: 'd',
      status: STATUSES[index % STATUSES.length], assignee: mouse, repo: null, created_by: 'human', timeline: '[]',
    });
    setExtra.run(index % 2 === 0 ? '主线 · 甲' : '主线 · 乙',
      `2026-01-01 00:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}`,
      index % 3 === 0 ? 'proj-a' : 'proj-b', id);
    ids.push(id);
  }
  return ids;
}

async function crew(t) {
  const workspaces = [
    { id: 'seat-a', displayName: '甲位', workDir: '/tmp' },
    { id: 'seat-b', displayName: '乙位', workDir: '/tmp' },
  ];
  const raw = [
    { id: 'mouse-a', workspace: 'seat-a', transport: 'terminal', terminal: { adapter: 'none' }, repos: [] },
    { id: 'mouse-alias', workspace: 'seat-a', transport: 'terminal', terminal: { adapter: 'none' }, repos: [] },
    { id: 'mouse-b', workspace: 'seat-b', transport: 'terminal', terminal: { adapter: 'none' }, repos: [] },
  ];
  const { call, ctx } = await boot(t, raw.map(agent => normalizeAgent(agent, workspaces)), {
    projects: [{ id: 'proj-a', name: 'A', prefix: 'PRA' }, { id: 'proj-b', name: 'B', prefix: 'PRB' }], workspaces,
  }, { workspaces, agents: raw });
  return { call, ctx };
}

async function walkPages(call, path, limit = 7) {
  const seen = [];
  let cursor = null;
  const pageCount = { empty: 0, total: 0 };
  for (let guard = 0; guard < 200; guard += 1) {
    const url = `${path}${path.includes('?') ? '&' : '?'}limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const answer = await call('GET', url);
    assert.equal(answer.status, 200, `${url}: ${JSON.stringify(answer.body)}`);
    assert.ok(Array.isArray(answer.body.orders), url);
    pageCount.total += 1;
    if (!answer.body.orders.length && answer.body.nextCursor) {
      throw new Error(`空页带着 nextCursor：${url}`);
    }
    seen.push(...answer.body.orders);
    cursor = answer.body.nextCursor;
    if (!cursor) return { rows: seen, pages: pageCount };
  }
  throw new Error('翻页 200 次还没到底');
}

// The old whole read: rows sorted by insertion, filtered in JavaScript by the
// same rules order-list.js applied before this order.
function oldFiltered(ctx, { status, project_id, assignee, thread, open }) {
  let rows = ctx.store.db.prepare('SELECT * FROM work_orders').all();
  if (project_id) rows = rows.filter(row => row.project_id === project_id);
  if (assignee) rows = rows.filter(row => row.assignee === assignee
    || (['mouse-a', 'mouse-alias'].includes(row.assignee) && ['mouse-a', 'mouse-alias'].includes(assignee)));
  if (status) rows = rows.filter(row => row.status === status);
  if (thread) rows = rows.filter(row => row.thread === thread);
  if (open) rows = rows.filter(row => !TERMINAL_STATES.includes(row.status));
  return rows.map(row => row.id);
}

test('paged walks with every filter equal what the old whole read filtered, with no empty page carrying a cursor', async (t) => {
  const { call, ctx } = await crew(t);
  seed(ctx, 150);

  for (const [name, query, expected] of [
    ['assignee 用别名问', 'assignee=mouse-alias', ctx.store.db.prepare("SELECT id FROM work_orders WHERE assignee IN ('mouse-a', 'mouse-alias')").all().map(row => row.id)],
    ['thread', `thread=${encodeURIComponent('主线 · 甲')}`, oldFiltered(ctx, { thread: '主线 · 甲' })],
    ['status', 'status=in_progress', oldFiltered(ctx, { status: 'in_progress' })],
    ['project', 'project_id=proj-a', oldFiltered(ctx, { project_id: 'proj-a' })],
    ['open', 'open=1', oldFiltered(ctx, { open: true })],
  ]) {
    const walked = await walkPages(call, `/api/orders?${query}`);
    assert.deepEqual(new Set(walked.rows.map(row => row.id)), new Set(expected), name);
    assert.equal(walked.rows.length, expected.length, `${name}：没有一张单回两次`);
  }

  const empty = await walkPages(call, `/api/orders?status=closed&thread=${encodeURIComponent('不存在')}`);
  assert.equal(empty.rows.length, 0);
});

test('assignee 别名在按页读里照 assignment.matches 算', async (t) => {
  const { call, ctx } = await crew(t);
  seed(ctx, 30);
  const walked = await walkPages(call, '/api/orders?assignee=mouse-a');
  const stored = walked.rows.map(row => row.assignee);
  assert.ok(stored.length > 0);
  assert.ok(stored.includes('mouse-alias'), '别名存着的单也在同一页页翻出来的集里');
  assert.ok(stored.every(name => ['mouse-a', 'mouse-alias'].includes(name)));
});

test('every read shape walks its index, and the rows examined track the matches instead of the table', async (t) => {
  const { ctx } = await crew(t);
  const { idsScanSql, lightScanSql, fullScanSql } = require('../src/lib/order-page-sql');
  const { DatabaseSync } = require('node:sqlite');
  const TERMINAL_SQL = `status NOT IN (${TERMINAL_STATES.map(state => `'${state}'`).join(', ')})`;
  const SCAN_OPTIONS = { terminalSql: TERMINAL_SQL };

  // Production db-store builds its statements from these same shapes with the
  // same TERMINAL_SQL derivation — pinned by reading the literals from the
  // production store's own schema below.
  assert.equal(TERMINAL_SQL, "status NOT IN ('closed')");

  const plan = (sql, params) => ctx.store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(params).map(row => row.detail).join(' | ');
  const pageBind = { limit: 51 };

  const unfiltered = plan(idsScanSql({}, SCAN_OPTIONS), pageBind);
  assert.match(unfiltered, /idx_orders_created_id/, `不带筛选的翻页走翻页索引：${unfiltered}`);
  const openPlan = plan(idsScanSql({ open: true }, SCAN_OPTIONS), { ...pageBind });
  assert.match(openPlan, /idx_orders_open/, `open=1 的翻页走在途部分索引：${openPlan}`);
  const threadPlan = plan(idsScanSql({ thread: true }, SCAN_OPTIONS), { ...pageBind, thread: '主线 · 甲' });
  assert.match(threadPlan, /idx_orders_thread/, `带 thread 的读走线程索引：${threadPlan}`);
  assert.doesNotMatch(threadPlan, /^SCAN/, `带 thread 的读不扫整表：${threadPlan}`);
  // 续页：整键行值比较也走索引（C-006：OR 链和可空写法都扫整表）
  for (const [name, presence, extra] of [
    ['无筛续页', {}, {}],
    ['open=1 续页', { open: true }, {}],
    ['一条线续页', { thread: true }, { thread: '主线 · 甲' }],
  ]) {
    const contPlan = plan(idsScanSql(presence, { ...SCAN_OPTIONS, cursor: true }),
      { ...pageBind, ...extra, before_at: '2026-01-01 00:00:30', before_id: 'APP-9999' });
    assert.match(contPlan, /SEARCH|idx_orders/, `${name}走索引不扫表：${contPlan}`);
    assert.doesNotMatch(contPlan, /^SCAN/, `${name}不是整表扫：${contPlan}`);
  }

  // 行数账：生产的 SQL 形状挂上探针函数跑，探针被调几次就是实际检查了几行。
  // 对照先行：去掉索引的同一批行，探针调用数必须跟着库涨，不涨这条量法就是坏的。
  const buildScale = (size, { indexes = true, threads = 0 } = {}) => {
    const scale = new DatabaseSync(':memory:');
    const columns = ctx.store.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'work_orders'").get().sql;
    const indexDdl = indexes
      ? `CREATE INDEX idx_orders_created_id ON work_orders(created_at, id);
         CREATE INDEX idx_orders_thread ON work_orders(thread, created_at, id);
         CREATE INDEX idx_orders_assignee ON work_orders(assignee);
         CREATE INDEX idx_orders_open ON work_orders(created_at, id) WHERE status NOT IN ('closed');`
      : '';
    scale.exec(`CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY); ${columns}; ${indexDdl}`);
    const insertRow = scale.prepare("INSERT INTO work_orders (id, title, status, assignee, thread, created_at, updated_at) VALUES (?, 't', ?, 'mouse-a', ?, ?, '2026-01-01')");
    for (let index = 0; index < size; index += 1) {
      // 大部分在终态、几乎没有目标线程——稀疏才有说服力：扫得多就是整库扫出来的
      const status = index % 20 === 0 ? 'in_progress' : 'closed';
      const thread = index < threads ? '主线 · 甲' : null;
      insertRow.run(`APP-${index}`, status, thread, `2026-01-01 00:00:${String(index % 60).padStart(2, '0')}`);
    }
    let examined = 0;
    scale.function('probe_rows', () => { examined += 1; return 1; });
    return { scale, count: () => examined };
  };
  const instrumented = (sql) => (sql.includes('WHERE')
    ? sql.replace(/(ORDER BY)/, 'AND probe_rows() $1')
    : sql.replace(/(ORDER BY)/, 'WHERE probe_rows() $1'));
  const examine = (sql, binds, size, options = {}) => {
    const { scale, count } = buildScale(size, options);
    const probed = instrumented(sql);
    assert.notEqual(probed, sql, '探针要插进 SQL 里');
    scale.prepare(probed).all(binds);
    scale.close();
    return count();
  };

  const controlSmall = examine(idsScanSql({}, SCAN_OPTIONS), { limit: 51 }, 200, { indexes: false });
  const controlLarge = examine(idsScanSql({}, SCAN_OPTIONS), { limit: 51 }, 2000, { indexes: false });
  assert.ok(controlLarge > controlSmall * 2, `对照（没索引）的检查行数要跟着库涨：200 张 ${controlSmall}、2000 张 ${controlLarge}——不涨这条量法就是坏的`);

  // 翻页（不带筛选）：只碰一页
  const pageSmall = examine(idsScanSql({}, SCAN_OPTIONS), { limit: 51 }, 200);
  const pageLarge = examine(idsScanSql({}, SCAN_OPTIONS), { limit: 51 }, 20000);
  assert.ok(pageLarge <= pageSmall * 2 + 50, `不带筛选翻一页检查的行数不随库涨：200 张 ${pageSmall}、20000 张 ${pageLarge}（对照 ${controlLarge}）`);

  // open=1 翻页：库里大部分在终态，一页还是一页
  const openSmall = examine(idsScanSql({ open: true }, SCAN_OPTIONS), { limit: 51 }, 200);
  const openLarge = examine(idsScanSql({ open: true }, SCAN_OPTIONS), { limit: 51 }, 20000);
  assert.ok(openLarge <= openSmall * 2 + 50, `open=1 翻一页检查的行数不随库涨：200 张 ${openSmall}、20000 张 ${openLarge}`);

  // 带 thread 翻页：一条线 10 张，2 万的库也只碰这 10 张
  for (const [size, threads] of [[200, 10], [20000, 10]]) {
    const { scale, count } = buildScale(size, { threads });
    const probed = instrumented(idsScanSql({ thread: true }, SCAN_OPTIONS));
    scale.prepare(probed).all({ thread: '主线 · 甲', limit: 51 });
    scale.close();
    assert.ok(count() <= threads + 51, `带 thread 翻页在 ${size} 张的库里检查 ${count()} 行，不超过这条线的 ${threads} 张加一页`);
  }

  // 续页实扫（C-006）：无筛 / open=1 / 一条线 × 三档，从库中间一个游标接着翻，
  // 实扫 ≤ limit+1 加个位数；同时间戳的续页（同戳按 id 续）也一样。
  const cursorBind = { before_at: '2026-01-01 00:00:30', before_id: 'APP-0050', limit: 51 };
  for (const [name, presence, extra] of [
    ['无筛', {}, {}],
    ['open=1', { open: true }, {}],
    ['一条线', { thread: true }, { thread: '主线 · 甲' }],
  ]) {
    for (const size of [200, 2000, 20000]) {
      const count = examine(idsScanSql(presence, { ...SCAN_OPTIONS, cursor: true }),
        { ...extra, ...cursorBind }, size, { threads: presence.thread ? 100 : 0 });
      assert.ok(count <= 51 + 9, `${name}续页在 ${size} 张的库里实扫 ${count} 行（上限 limit+1 加个位数）`);
    }
  }

  // 无页 thread（light）：同样只碰这条线的
  for (const [size, threads] of [[200, 10], [20000, 10]]) {
    const { scale, count } = buildScale(size, { threads });
    const probed = instrumented(lightScanSql({ thread: true }, SCAN_OPTIONS));
    scale.prepare(probed).all({ thread: '主线 · 甲' });
    scale.close();
    assert.ok(count() <= threads, `无页 thread 在 ${size} 张的库里检查 ${count()} 行，不超过这条线的 ${threads} 张`);
  }

  // open=1 无页（light）：在途很少时检查行数只在途那些
  for (const size of [200, 20000]) {
    const { scale, count } = buildScale(size);
    const probed = instrumented(lightScanSql({ open: true }, SCAN_OPTIONS));
    scale.prepare(probed).all({});
    scale.close();
    const opens = Math.ceil(size / 20) + 50;
    assert.ok(count() <= opens, `open=1 无页在 ${size} 张的库里检查 ${count()} 行，不超过在途的 ${opens} 张（整库扫就是 ${size} 张）`);
  }

  // full 扫描同一形状（brief 不在时走 full）
  const fullPlan = plan(fullScanSql({ open: true }, SCAN_OPTIONS), {});
  assert.match(fullPlan, /idx_orders_open/, `open=1 的整行读也走在途索引：${fullPlan}`);
});

test('an asked-for filter with zero matches answers an empty set, never everybody', async (t) => {
  const { call, ctx } = await crew(t);
  seed(ctx, 9);
  // B4：经办人问了、库里一个别名都对不上 ⇒ 空集。退化成「没筛」就会把别人的单全回出去。
  for (const query of [
    'thread=%E4%B8%BB%E7%BA%BF%20%C2%B7%20%E7%94%B2&assignee=never-stored',
    'open=1&assignee=never-stored',
    'limit=5&assignee=never-stored',
    'limit=5&thread=%E4%B8%BB%E7%BA%BF%20%C2%B7%20%E7%94%B2&assignee=never-stored',
  ]) {
    const answer = await call('GET', `/api/orders?${query}`);
    assert.equal(answer.status, 200, query);
    const rows = Array.isArray(answer.body) ? answer.body : answer.body.orders;
    assert.equal(rows.length, 0, `零匹配的经办人只回空集：${query} 回了 ${rows.length} 张`);
  }
  // 对照：真在库里的经办人照常回他的（量法没把有东西的筛子也卡死）
  const control = await call('GET', '/api/orders?open=1&assignee=mouse-a');
  assert.ok((Array.isArray(control.body) ? control.body : control.body.orders).length > 0, '对照：真经办人有单回');
});

test('an empty or repeated thread is a 400 before any read, never a silently dropped filter', async (t) => {
  const { call, ctx } = await crew(t);
  seed(ctx, 3);
  // B5：空 thread 要是放过去，门当它有筛、presence 当它没有 ⇒ 整库回出去。
  for (const query of ['thread=', 'thread=&open=1', 'thread=&limit=5', 'thread=&thread=x', 'thread=&thread=x&limit=5']) {
    const answer = await call('GET', `/api/orders?${query}`);
    assert.equal(answer.status, 400, `空/重复 thread 要拒：${query} 回了 ${answer.status}`);
  }
  // 对照：正常的 thread 照样 200（门没把好筛子也卡死）
  const control = await call('GET', '/api/orders?thread=%E4%B8%BB%E7%BA%BF');
  assert.equal(control.status, 200, '对照：正常 thread 照常');
});

test('the gate answers 400 list_needs_page for unbounded reads and 200 for the bounded ones', async (t) => {
  const { call, ctx } = await crew(t);
  seed(ctx, 3);
  for (const query of ['', 'assignee=mouse-a', 'brief=1', 'project_id=proj-a', 'status=in_progress']) {
    const answer = await call('GET', `/api/orders${query ? `?${query}` : ''}`);
    assert.equal(answer.status, 400, query || '(裸)');
    assert.equal(answer.body.code, 'list_needs_page', query);
  }
  const first = await call('GET', '/api/orders?ids=APP-0001');
  assert.equal(first.status, 200);
  assert.ok(Array.isArray(first.body));
  const open = await call('GET', '/api/orders?open=1');
  assert.equal(open.status, 200);
  assert.ok(Array.isArray(open.body));
  const thread = await call('GET', `/api/orders?thread=${encodeURIComponent('主线 · 甲')}`);
  assert.equal(thread.status, 200);
  assert.ok(Array.isArray(thread.body));
  assert.ok(thread.body.every(row => row.thread === '主线 · 甲'));
});

test('a cursor bound to other filters answers invalid_cursor, including assignee and thread', async (t) => {
  const { call, ctx } = await crew(t);
  seed(ctx, 30);
  const first = await call('GET', '/api/orders?limit=7&assignee=mouse-a');
  assert.equal(first.status, 200);
  assert.ok(first.body.nextCursor);
  for (const other of ['assignee=mouse-b', `thread=${encodeURIComponent('主线 · 甲')}`, 'status=closed']) {
    const reused = await call('GET', `/api/orders?limit=7&${other}&cursor=${encodeURIComponent(first.body.nextCursor)}`);
    assert.equal(reused.status, 400, other);
    assert.equal(reused.body.code, 'invalid_cursor');
  }
  const same = await call('GET', `/api/orders?limit=7&assignee=mouse-a&cursor=${encodeURIComponent(first.body.nextCursor)}`);
  assert.equal(same.status, 200, '同一组筛法的游标照样能用');
});
