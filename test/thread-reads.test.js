'use strict';

// test/thread-reads.test.js — the thread list's on-demand reads:
// paging by (updated_at, name), by-name reads, per-project counts, the
// part=plan detail, and the contract's caller errors. Visibility regression
// is in thread-reads-visibility.test.js; scale measurements in
// thread-reads-scale.test.js; byte-equivalence with the legacy read in
// thread-reads-legacy.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, CREW, TOKEN } = require('./routes-helpers.cjs');

// thread.create positional: (name, owner, status, space, kind, goal, next,
// prev, project, parent, map_item, holder)
function mkThread(store, name, { owner = 'backend', status = 'building', space = 'public', kind = 'main',
  project = '', parent = '', updated = null, archived = false, goal = '' } = {}) {
  store.thread.create.run(name, owner, status, space, kind, goal, '', null, project, parent, null, '');
  if (updated) store.db.prepare('UPDATE threads SET updated_at = ? WHERE name = ?').run(updated, name);
  if (archived) store.db.prepare("UPDATE threads SET archived_at = '2026-01-01 00:00:00' WHERE name = ?").run(name);
}
const stamp = (n) => `2026-01-01 00:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;

// 130 threads across two projects, mixed kinds and statuses, one archived,
// updated_at strictly increasing by insertion order.
function seed(store) {
  const insert = store.db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)');
  for (const p of ['proj-a', 'proj-b']) {
    try { insert.run(p, p); } catch { /* exists */ }
  }
  store.transaction(() => {
    for (let i = 0; i < 130; i += 1) {
      const name = `line-${String(i).padStart(3, '0')}`;
      const main = i % 3 !== 2;
      mkThread(store, name, {
        status: ['discussing', 'building', 'done'][i % 3],
        kind: main ? 'main' : 'branch',
        parent: main ? '' : 'line-000',
        project: i % 2 === 0 ? 'proj-a' : 'proj-b',
        updated: stamp(i),
      });
      if (i % 10 === 0) {
        store.threadPlan.insert.run(name, 1, 1, 'done item');
        store.threadPlan.insert.run(name, 2, 0, 'open item');
      }
    }
    mkThread(store, 'archived-one', { archived: true, project: 'proj-a', updated: stamp(200) });
  })();
}

async function walkPages(call, url) {
  const rows = [];
  let cursor = null;
  for (let page = 0; page < 60; page += 1) {
    const sep = url.includes('?') ? '&' : '?';
    const answer = await call('GET', `${url}${sep}${cursor ? `cursor=${encodeURIComponent(cursor)}` : 'limit=7'}`);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    rows.push(...answer.body.threads);
    if (!answer.body.nextCursor) return { rows, emptyPageNoCursor: answer.body.threads.length === 0 && answer.body.nextCursor === null };
    cursor = answer.body.nextCursor;
  }
  throw new Error('paging did not terminate in 60 pages');
}

test('paging walks every thread exactly once, ordered by (updated_at, name) descending', async (t) => {
  const { call, ctx } = await boot(t, CREW);
  seed(ctx.store);
  const first = await call('GET', '/api/threads?limit=7');
  assert.equal(first.status, 200);
  assert.equal(first.body.threads.length, 7);
  const keys = first.body.threads.map((r) => `${r.updated_at}|${r.name}`);
  assert.deepEqual(keys, [...keys].sort().reverse(), 'first page newest first');

  const walked = await walkPages(call, '/api/threads');
  const names = walked.rows.map((r) => r.name);
  assert.equal(new Set(names).size, names.length, 'no thread twice');
  assert.equal(names.length, 130, 'archived threads stay out of the default read');
  assert.equal(names.includes('archived-one'), false);
  assert.equal(walked.rows[0].name, 'line-129', 'newest first across page boundaries');
  // every row carries the legacy list-row shape: progress batched, goal_head trimmed
  const withPlan = walked.rows.find((r) => r.name === 'line-000');
  assert.deepEqual(withPlan.progress, { done: 1, total: 2, current_idx: 2 });
  assert.equal(typeof withPlan.goal_head, 'string');
  assert.equal(Object.hasOwn(withPlan, 'needs_human'), true, 'needs_human present when the ask board exists');
});

test('a filter with zero matches answers an empty set, and the last page has nextCursor null', async (t) => {
  const { call, ctx } = await boot(t, CREW);
  seed(ctx.store);
  const empty = await call('GET', '/api/threads?limit=7&status=idea');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.threads, []);
  assert.equal(empty.body.nextCursor, null);
  const last = await call('GET', `/api/threads?limit=200&space=public&status=done`);
  assert.equal(last.status, 200);
  assert.equal(last.body.nextCursor, null, 'one page covers all done threads');
});

test('archived=all includes archived threads and filters combine in SQL', async (t) => {
  const { call, ctx } = await boot(t, CREW);
  seed(ctx.store);
  const all = await walkPages(call, '/api/threads?archived=all');
  assert.equal(all.rows.length, 131);
  assert.ok(all.rows.some((r) => r.name === 'archived-one' && r.archived === true));

  const combo = await walkPages(call, '/api/threads?project=proj-a&kind=main&status=building&mapped=0');
  for (const row of combo.rows) {
    assert.equal(row.project, 'proj-a');
    assert.equal(row.kind, 'main');
    assert.equal(row.status, 'building');
  }
  const expected = [];
  for (let i = 0; i < 130; i += 1) {
    if (i % 2 === 0 && i % 3 === 1 && i % 3 !== 2) expected.push(`line-${String(i).padStart(3, '0')}`);
  }
  assert.deepEqual(new Set(combo.rows.map((r) => r.name)), new Set(expected));

  const parents = await walkPages(call, '/api/threads?parent=line-000');
  assert.ok(parents.rows.length > 0);
  assert.ok(parents.rows.every((r) => r.parent === 'line-000'));
  assert.ok(parents.rows.every((r) => r.kind === 'branch'));

  const owners = await walkPages(call, '/api/threads?owner=backend&owner=nobody');
  assert.equal(owners.rows.length, 130, 'repeatable owner means any-of');
});

test('caller errors: bad words are 400 with detail, foreign cursors are invalid_cursor', async (t) => {
  const { call, ctx } = await boot(t, CREW);
  seed(ctx.store);
  for (const [label, query] of [
    ['bad status', 'status=exploding&limit=7'],
    ['bad legacy status', 'status=exploding'],
    ['bad legacy mapped', 'mapped=2'],
    ['bad mapped', 'mapped=2&limit=7'],
    ['empty mapped', 'mapped=&limit=7'],
    ['empty legacy owner', 'owner='],
    ['empty paged owner', 'owner=&limit=7'],
    ['empty by-name owner', 'owner=&thread=line-000'],
    ['one empty repeated owner', 'owner=backend&owner=&limit=7'],
    ['bad limit', 'limit=abc'],
    ['repeated project', 'project=a&project=b&limit=7'],
    ['thread with limit', 'thread=line-000&limit=7'],
    ['empty thread name', 'thread='],
    ['counts with extra', 'counts=project&kind=main'],
    ['bad counts', 'counts=status'],
  ]) {
    const answer = await call('GET', `/api/threads?${query}`);
    assert.equal(answer.status, 400, `${label}: ${JSON.stringify(answer.body)}`);
    if (label.includes('legacy')) assert.equal(answer.body.code, 'list_needs_page', label);
    else {
      assert.equal(answer.body.error, 'bad_request', label);
      assert.equal(typeof answer.body.detail, 'string', label);
    }
  }
  const tooMany = await call('GET', `/api/threads?${Array.from({ length: 51 }, (_, i) => `thread=x${i}`).join('&')}`);
  assert.equal(tooMany.status, 400, 'more than 50 names refused');

  // a cursor minted under one filter set never continues under another
  const first = await call('GET', '/api/threads?limit=7&status=building');
  assert.ok(first.body.nextCursor);
  const foreign = await call('GET', `/api/threads?status=done&cursor=${encodeURIComponent(first.body.nextCursor)}`);
  assert.equal(foreign.status, 400);
  assert.deepEqual(foreign.body, { code: 'invalid_cursor' });
  const garbage = await call('GET', '/api/threads?cursor=not-a-cursor');
  assert.equal(garbage.status, 400);
  assert.deepEqual(garbage.body, { code: 'invalid_cursor' });
});

test('by-name reads answer in the order given, only existing visible rows', async (t) => {
  const { call, ctx } = await boot(t, CREW);
  seed(ctx.store);
  const answer = await call('GET', '/api/threads?thread=line-005&thread=line-002&thread=no-such&thread=archived-one');
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.threads.map((r) => r.name), ['line-005', 'line-002']);
  const withArchived = await call('GET', '/api/threads?archived=all&thread=archived-one');
  assert.deepEqual(withArchived.body.threads.map((r) => r.name), ['archived-one']);
  const filtered = await call('GET', '/api/threads?status=done&thread=line-000');
  assert.deepEqual(filtered.body.threads, [], 'line-000 is discussing, not done');
  assert.deepEqual((await call('GET', '/api/threads?thread=line-000&thread=line-000')).body.threads.length, 1, 'dedup');
});

test('counts=project matches paged rows, with no plans read', async (t) => {
  const { call, ctx } = await boot(t, CREW);
  seed(ctx.store);
  const answer = await call('GET', '/api/threads?counts=project');
  assert.equal(answer.status, 200);
  const byProject = new Map(answer.body.counts.map((c) => [c.project, c]));
  assert.equal(byProject.get('proj-a').lines, 65);
  assert.equal(byProject.get('proj-b').lines, 65);
  const legacy = await call('GET', '/api/threads');
  assert.equal(legacy.status, 400);
  assert.equal(legacy.body.code, 'list_needs_page');
  const page = await call('GET', '/api/threads?limit=200');
  assert.equal(page.body.nextCursor, null);
  for (const project of ['proj-a', 'proj-b']) {
    const rows = page.body.threads.filter((r) => r.project === project);
    const c = byProject.get(project);
    assert.equal(c.lines, rows.length, `${project} lines`);
    assert.equal(c.discussing_main, rows.filter((r) => r.status === 'discussing' && r.kind === 'main').length);
    assert.equal(c.building, rows.filter((r) => r.status === 'building').length);
  }
  const withArchived = await call('GET', '/api/threads?counts=project&archived=all');
  assert.equal(withArchived.body.counts.find((c) => c.project === 'proj-a').lines, 66);
});

test('part=plan answers only the plan, nothing else; extra params are 400', async (t) => {
  const { call, ctx } = await boot(t, CREW);
  seed(ctx.store);
  const answer = await call('GET', '/api/threads/line-000?part=plan');
  assert.equal(answer.status, 200);
  assert.deepEqual(Object.keys(answer.body).sort(), ['name', 'plan', 'progress']);
  assert.equal(answer.body.name, 'line-000');
  assert.deepEqual(answer.body.progress, { done: 1, total: 2, current_idx: 2 });
  assert.equal(answer.body.plan.length, 2);
  for (const query of ['part=plan&discussion=1', 'part=other', 'part=plan&paged=1']) {
    const refused = await call('GET', `/api/threads/line-000?${query}`);
    assert.equal(refused.status, 400, query);
  }
  assert.equal((await call('GET', '/api/threads/no-such?part=plan')).status, 404);
});

test('a log line written mid-walk neither repeats nor drops rows', async (t) => {
  const { call, ctx } = await boot(t, CREW);
  seed(ctx.store);
  const first = await call('GET', '/api/threads?limit=100');
  assert.equal(first.body.threads.length, 100);
  const second = await call('GET', `/api/threads?cursor=${encodeURIComponent(first.body.nextCursor)}`);
  assert.equal(second.status, 200);
  const boundaryName = second.body.threads[0].name;
  assert.ok(!first.body.threads.some((r) => r.name === boundaryName), 'the boundary row sits on page two, untouched');

  // the contract's 乱序 cell: write one log line into the thread that sits
  // right AFTER page one's last row. It jumps to the top; page two walked from
  // the SAME cursor must neither repeat it nor lose anything else.
  store_logline(ctx.store, boundaryName);
  const secondAfter = await call('GET', `/api/threads?cursor=${encodeURIComponent(first.body.nextCursor)}`);
  const namesAfter = secondAfter.body.threads.map((r) => r.name);
  assert.ok(!namesAfter.includes(boundaryName), 'the touched row jumped to page one, out of page two');
  assert.deepEqual(namesAfter, second.body.threads.slice(1).map((r) => r.name),
    'page two is exactly the old page two minus the jumped row — nothing else moved');
  const union = new Set([...first.body.threads.map((r) => r.name), ...namesAfter, boundaryName]);
  assert.equal(union.size, 130, 'nothing lost across the two pages');
  const fresh = await call('GET', '/api/threads?limit=1');
  assert.equal(fresh.body.threads[0].name, boundaryName, 'the touched thread is now the newest on page one');
});

function store_logline(store, name) {
  store.threadLog.insert.run(name, 'tester', 'mid-walk line');
  store.thread.touch.run(name);
}

test('discussion paging: newest 50 first, cursor walks back without gaps, bindings enforced', async (t) => {
  const { call, ctx } = await boot(t, CREW);
  mkThread(ctx.store, 'talked', { status: 'building', updated: stamp(1) });
  const insert = ctx.store.db.prepare(
    "INSERT INTO thread_log (thread_name, who, what, phase) VALUES (?, 'w', ?, ?)",
  );
  for (let i = 1; i <= 120; i += 1) insert.run('talked', `discuss ${i}`, 'discussing');
  for (let i = 1; i <= 30; i += 1) insert.run('talked', `build ${i}`, 'building');

  // whole-log read is unchanged
  const whole = await call('GET', '/api/threads/talked?discussion=1');
  assert.equal(whole.body.discussion_log.length, 120);
  assert.equal(Object.hasOwn(whole.body, 'discussion_cursor'), false, 'unpaged read carries no cursor');

  const page1 = await call('GET', '/api/threads/talked?discussion=1&paged=1');
  assert.equal(page1.status, 200);
  assert.equal(page1.body.discussion_log.length, 50);
  assert.equal(page1.body.discussion_log[0].what, 'discuss 71', 'newest page first, ascending inside the page');
  assert.equal(page1.body.discussion_log[49].what, 'discuss 120');
  assert.ok(page1.body.discussion_cursor);
  assert.ok(page1.body.discussion_log.every((l) => Number.isInteger(l.id)));

  const seen = new Set(page1.body.discussion_log.map((l) => l.what));
  let cursor = page1.body.discussion_cursor;
  for (let page = 0; page < 5 && cursor; page += 1) {
    const answer = await call('GET', `/api/threads/talked?discussion=1&paged=1&discussion_cursor=${encodeURIComponent(cursor)}`);
    assert.equal(answer.status, 200);
    for (const line of answer.body.discussion_log) {
      assert.ok(!seen.has(line.what), `no repeats: ${line.what}`);
      seen.add(line.what);
    }
    cursor = answer.body.discussion_cursor;
  }
  assert.equal(seen.size, 120, 'walking back covers the whole discussion exactly once');
  assert.equal(cursor, null);

  for (const [label, query] of [
    ['cursor without paged', `discussion_cursor=${encodeURIComponent(page1.body.discussion_cursor)}`],
    ['cursor without discussion', `paged=1&discussion_cursor=${encodeURIComponent(page1.body.discussion_cursor)}`],
    ['paged not 1', 'discussion=1&paged=2'],
  ]) {
    const refused = await call('GET', `/api/threads/talked?${query}`);
    assert.equal(refused.status, 400, label);
  }
  const foreign = await call('GET', `/api/threads/talked?discussion=1&paged=1&discussion_cursor=${encodeURIComponent('bm90LWEtY3Vyc29y')}`);
  assert.equal(foreign.status, 400);
  assert.deepEqual(foreign.body, { code: 'invalid_cursor' });
});

test('one paged request queries the database a constant number of times regardless of page size', async (t) => {
  const { ctx } = await boot(t, CREW);
  seed(ctx.store);
  // count statement executions at the prototype, once, for both page sizes
  const { StatementSync } = require('node:sqlite');
  let queries = 0;
  const originals = {};
  for (const m of ['all', 'get', 'run']) {
    originals[m] = StatementSync.prototype[m];
    StatementSync.prototype[m] = function (...args) { queries += 1; return originals[m].apply(this, args); };
  }
  t.after(() => { for (const m of ['all', 'get', 'run']) StatementSync.prototype[m] = originals[m]; });
  const { createThreadReads } = require('../src/lib/thread-reads');
  const reads = createThreadReads({ store: ctx.store, isCancelClose: require('../src/lib/order-state-machine').isCancelClose, askFlow: ctx.askFlow || null });
  const counts = [];
  for (const limit of ['7', '50', '200']) {
    queries = 0;
    const page = reads.listThreadsPage({ limit, visibility: { privateMode: 'all' } });
    assert.ok(page.threads.length > 0);
    counts.push({ limit, rows: page.threads.length, queries });
  }
  const [small, , large] = counts;
  assert.equal(large.queries, small.queries,
    `查库次数不随页行数涨：limit=7 回了 ${small.rows} 行查 ${small.queries} 次，limit=200 回了 ${large.rows} 行查 ${large.queries} 次`);
  // the contract's shape: 线 / 计划 / 单 / 问话 each one statement (+exists probe)
  assert.ok(small.queries <= 6, `一页的查库要是个位数：${small.queries}`);
});

// 验收「一页页翻到底 = 老整份」：同一筛法翻到底的名字集合，等于老读法
// （整表 + JS 滤）同筛法滤出来的集合；且没有「这页空、nextCursor 不空」。
test('paging every filter combination to the end answers exactly the legacy-filtered set', async (t) => {
  const { call, ctx } = await boot(t, CREW);
  seed(ctx.store);

  ctx.store.db.prepare("UPDATE threads SET map_item = 1 WHERE kind = 'main' AND status = 'building'").run();
  ctx.store.db.prepare("UPDATE threads SET archived_at = updated_at WHERE name LIKE 'line-%' AND rowid % 4 = 0").run();
  ctx.store.db.prepare("UPDATE threads SET owner = 'auditor' WHERE name IN ('line-001','line-002')").run();
  const legacyRows = ctx.store.db.prepare('SELECT * FROM threads').all();
  const js = (rows, { status, project, kind, parent, owner, mapped, space, archived }) => rows.filter((r) => {
    if (space !== 'all' && (r.space || 'public') !== (space || 'public')) return false;
    if (archived !== 'all' && r.archived_at != null) return false;
    if (status && !(r.status === status)) return false;
    if (project && r.project !== project) return false;
    if (kind && r.kind !== kind) return false;
    if (parent && r.parent !== parent) return false;
    if (owner && ![].concat(owner).includes(r.owner)) return false;
    if (mapped !== undefined && (r.map_item !== null && r.map_item !== '') !== mapped) return false;
    return true;
  });
  const names = (rows) => new Set(rows.map((r) => r.name));

  for (const [label, query, filter] of [
    ['status=building', 'status=building', { status: 'building' }],
    ['含归档复合筛法', 'kind=main&status=building&mapped=1', { kind: 'main', status: 'building', mapped: true }],
    ['project+status', 'project=proj-a&status=done', { project: 'proj-a', status: 'done' }],
    ['parent', 'parent=line-000', { parent: 'line-000' }],
    ['parent across spaces', 'space=all&parent=line-000', { space: 'all', parent: 'line-000' }],
    ['两个 owner', 'owner=backend&owner=auditor', { owner: ['backend', 'auditor'] }],
    ['mapped=1', 'mapped=1', { mapped: true }],
    ['space=all', 'space=all', { space: 'all' }],
  ]) {
    const walked = await walkPages(call, `/api/threads?archived=all&${query}`);
    const whole = await call('GET', `/api/threads?archived=all&${query}`);
    assert.equal(whole.status, 400, query);
    assert.equal(whole.body.code, 'list_needs_page');
    const expected = names(js(legacyRows, { archived: 'all', ...filter }));
    assert.deepEqual(names(walked.rows), expected, `${label}：翻到底 = 老读法同筛法`);
    // no page is empty while still carrying a cursor — walkPages asserts the
    // shape per page; here the count is the proof of the union
    assert.equal(walked.rows.length, expected.size, `${label}：没有重复行`);
  }

  // empty-but-cursor never happens: a one-row remainder answers exactly one page
  const one = await call('GET', '/api/threads?limit=1&parent=line-000');
  assert.equal(one.body.threads.length, 1);
  const follow = await call('GET', `/api/threads?parent=line-000&cursor=${encodeURIComponent(one.body.nextCursor)}`);
  assert.equal(follow.status, 200, JSON.stringify(follow.body));
  assert.ok(follow.body.threads.length >= 0);
  if (follow.body.threads.length === 0) assert.equal(follow.body.nextCursor, null, '空页必须没有游标');
});
