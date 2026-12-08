import test from 'node:test';
import assert from 'node:assert/strict';
import { createPagedSelection } from '../src/pagedSelection.js';

const reader = read => createPagedSelection(read, { rowsOf: page => page.rows, keyOf: row => row.id });
const page = (ids, nextCursor) => ({ rows: ids.map(id => ({ id })), nextCursor });

test('a failed continuation retains rows and retries the same cursor once; overlapping rows are deduplicated', async t => {
  const calls = [];
  const list = reader(async cursor => {
    calls.push(cursor);
    if (cursor === null) return page(['a', 'b'], 'next');
    if (calls.length === 2) throw Object.assign(new Error('无效的游标'), { code: 'invalid_cursor' });
    return page(['b', 'c'], null);
  });
  t.after(list.dispose);
  await list.start();
  await list.more();
  assert.equal(list.snapshot().error.code, 'invalid_cursor');
  assert.deepEqual(list.snapshot().data.rows, page(['a', 'b']).rows);
  await Promise.all([list.more(), list.more()]);
  assert.deepEqual(list.snapshot().data.rows, page(['a', 'b', 'c']).rows);
  assert.equal(list.snapshot().error, null);
  await list.more();
  assert.deepEqual(calls, [null, 'next', 'next']);
});

test('a selected query disposes its in-flight page before the next query starts', async t => {
  let finishOld, oldSignal;
  const old = reader((cursor, signal) => {
    if (cursor === null) return page(['old'], 'old-second');
    oldSignal = signal;
    return new Promise(resolve => { finishOld = resolve; });
  });
  const published = [];
  old.subscribe(state => published.push(state));
  await old.start();
  const inFlight = old.more();
  old.dispose();
  const selected = reader(async cursor => {
    assert.equal(cursor, null);
    return page(['new'], null);
  });
  t.after(selected.dispose);
  await selected.start();
  finishOld(page(['stale'], null));
  await inFlight;
  assert.equal(oldSignal.aborted, true);
  assert.equal(published.at(-1).data.rows[0].id, 'old');
  assert.deepEqual(selected.snapshot().data.rows, page(['new']).rows);
});
