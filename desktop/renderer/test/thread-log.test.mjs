import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { load, mounted, nodes, text, flush } from './board-test-harness.mjs';

const threadLogReader = load('board/threadLogReader.js', 'threadLogReader');

const entry = (id, what) => ({ id, at: '2026-01-01 10:00:00', who: 'w', what });
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

function harness(t, { latest, cursor, view = 'discussing', refuse = () => false }) {
  const pending = [];
  const api = path => {
    const request = deferred();
    pending.push({ path, ...request });
    if (refuse(path)) request.reject(new Error('boom'));
    return request.promise;
  };
  const h = mounted('../src/board/ThreadLog.jsx', {
    readPage: threadLogReader(api, '线'), view, latest, cursor,
    renderEntry: (row, index) => React.createElement('p', { key: row.id ?? index }, row.what),
  });
  t.after(h.close);
  const pageEnd = () => nodes(h.render()).find(node => node.type?.name === 'PageEnd');
  const click = () => { pageEnd().props.onMore(); h.render(); };
  const shown = () => nodes(h.render()).filter(node => node.type === 'p').map(text);
  return { h, pending, click, pageEnd, shown };
}

test('the older page lands above the newest one, the line disappears at the end, and a failure keeps what is shown', async (t) => {
  const row = harness(t, { latest: [entry(3, 'same'), entry(4, 'b')], cursor: 'start' });
  assert.deepEqual(row.shown(), ['same', 'b']);
  assert.equal(row.pageEnd().props.nextCursor, 'start');
  assert.equal(row.pageEnd().props.moreText, '更早的日志');

  row.click();
  await flush();
  assert.equal(row.pending.length, 1);
  assert.match(row.pending[0].path, /\?log_cursor=start$/);
  row.pending[0].resolve({ log: [entry(1, 'a'), entry(2, 'same')], log_cursor: 'older' });
  await flush();
  assert.deepEqual(row.shown(), ['a', 'same', 'same', 'b'], 'older lines go above; both same-text lines stay');

  assert.equal(row.pageEnd().props.nextCursor, 'older');
  row.click();
  await flush();
  assert.equal(row.pending.length, 2);
  row.pending[1].reject(new Error('boom'));
  await flush();
  assert.deepEqual(row.shown(), ['a', 'same', 'same', 'b'], 'a failed read clears nothing already shown');
  assert.ok(row.pageEnd().props.error, 'the failed line offers one more read');

  row.click();
  await flush();
  assert.equal(row.pending.length, 3);
  row.pending[2].resolve({ log: [], log_cursor: null });
  await flush();
  assert.deepEqual(row.shown(), ['a', 'same', 'same', 'b']);
  assert.equal(row.pageEnd(), undefined, 'the line disappears at the end');
});

test('a polling refresh of the newest page does not duplicate an id already shown', async (t) => {
  const row = harness(t, { latest: [entry(3, 'same'), entry(4, 'b')], cursor: 'start' });
  row.click();
  await flush();
  row.pending[0].resolve({ log: [entry(2, 'older'), entry(3, 'same')], log_cursor: null });
  await flush();
  assert.deepEqual(row.shown(), ['older', 'same', 'b'], 'the id wins over the text');
  row.h.render({ latest: [entry(4, 'b'), entry(5, 'new')], cursor: 'next' });
  await flush();
  assert.deepEqual(row.shown(), ['older', 'same', 'b', 'new'], 'every id once');
  assert.equal(row.pending.length, 1, 'the slid newest page still touches the lines already shown');
});

const pageOf = (from, to, next) => ({
  log: Array.from({ length: to - from + 1 }, (_, index) => entry(from + index, `line ${from + index}`)),
  log_cursor: next,
});
const seq = lines => lines.map(line => Number(line.split(' ')[1]));

async function pagedToTheTop(t) {
  const row = harness(t, { latest: pageOf(71, 120, 'c71').log, cursor: 'c71' });
  assert.equal(row.shown().length, 50);
  row.click();
  await flush();
  row.pending[0].resolve(pageOf(21, 70, 'c21'));
  await flush();
  row.click();
  await flush();
  row.pending[1].resolve(pageOf(1, 20, null));
  await flush();
  assert.deepEqual(seq(row.shown()), Array.from({ length: 120 }, (_, i) => i + 1), 'paged to the start of the log');
  assert.equal(row.pageEnd(), undefined, 'nothing left to read');
  return row;
}

test('three polls that each add one line read nothing and report no error', async (t) => {
  const row = await pagedToTheTop(t);
  for (const [from, to] of [[72, 121], [73, 122], [74, 123]]) {
    row.h.render({ latest: pageOf(from, to, `c${from}`).log, cursor: `c${from}` });
    await flush();
  }
  assert.equal(row.pending.length, 2, 'a newest page that still touches the shown lines is no gap to read');
  assert.deepEqual(seq(row.shown()), Array.from({ length: 123 }, (_, i) => i + 1), 'each new line lands once');
  assert.equal(row.pageEnd(), undefined, 'and no error line shows up');
});

test('a poll that needs no read reports no error even if a read would have failed', async (t) => {
  let armed = false;
  const row = harness(t, {
    latest: pageOf(71, 120, 'c71').log,
    cursor: 'c71',
    refuse: () => armed,
  });
  row.click();
  await flush();
  row.pending[0].resolve(pageOf(21, 70, 'c21'));
  await flush();
  row.click();
  await flush();
  row.pending[1].resolve(pageOf(1, 20, null));
  await flush();
  const reads = row.pending.length;
  armed = true;
  row.h.render({ latest: pageOf(72, 121, 'c72').log, cursor: 'c72' });
  await flush();
  assert.equal(row.pending.length, reads, 'the newest page still touches the shown lines');
  assert.equal(row.pageEnd(), undefined, 'a read that never had to happen cannot report its failure');
  assert.deepEqual(seq(row.shown()), Array.from({ length: 121 }, (_, i) => i + 1));
});

test('a poll that jumps past a page reads the gap back, no line twice and none missing', async (t) => {
  const row = await pagedToTheTop(t);
  row.h.render({ latest: pageOf(131, 180, 'c131').log, cursor: 'c131' });
  row.h.render();
  await flush();
  assert.equal(row.pending.length, 3, 'sixty lines arrived: the newest page no longer touches what is shown');
  assert.match(row.pending[2].path, /\?log_cursor=c131$/);
  row.pending[2].resolve(pageOf(81, 130, 'c81'));
  await flush();
  assert.deepEqual(seq(row.shown()), Array.from({ length: 180 }, (_, i) => i + 1), 'one line each, nothing missing');
  assert.equal(row.pageEnd(), undefined, 'filled, nothing left to read');
});

test('a gap that cannot be read back keeps the lines shown and offers one more read', async (t) => {
  const row = await pagedToTheTop(t);
  row.h.render({ latest: pageOf(131, 180, 'c131').log, cursor: 'c131' });
  row.h.render();
  await flush();
  assert.equal(row.pending.length, 3);
  row.pending[2].reject(new Error('boom'));
  await flush();
  assert.deepEqual(seq(row.shown()), [...Array.from({ length: 120 }, (_, i) => i + 1), ...Array.from({ length: 50 }, (_, i) => i + 131)], 'what is already shown stays');
  assert.ok(row.pageEnd().props.error, 'the line that could not be read offers one more read');

  row.click();
  await flush();
  assert.equal(row.pending.length, 4, 'the retry reads the same gap again');
  row.pending[3].resolve(pageOf(81, 130, 'c81'));
  await flush();
  assert.deepEqual(seq(row.shown()), Array.from({ length: 180 }, (_, i) => i + 1), 'the retry fills the gap in');
  assert.equal(row.pageEnd(), undefined);
});

test('a gap that arrives while the first gap is still being read is still filled in', async (t) => {
  const upto = n => Array.from({ length: n }, (_, i) => i + 1);
  const row = await pagedToTheTop(t);
  row.h.render({ latest: pageOf(131, 180, 'c131').log, cursor: 'c131' });
  row.h.render();
  await flush();
  assert.equal(row.pending.length, 3, 'the first gap is being read');

  row.h.render({ latest: pageOf(191, 240, 'c191').log, cursor: 'c191' });
  row.h.render();
  await flush();
  assert.equal(row.pending.length, 4, 'a second gap replaces the read still in flight');
  assert.match(row.pending[3].path, /\?log_cursor=c191$/);

  row.pending[3].resolve(pageOf(141, 190, 'c141'));
  await flush();
  row.h.render();
  await flush();
  assert.equal(row.pending.length, 5, 'one more page reaches the lines already shown');
  row.pending[4].resolve(pageOf(91, 140, 'c91'));
  await flush();
  row.h.render();
  await flush();
  assert.deepEqual(seq(row.shown()), upto(240), 'both gaps filled, no line twice and none missing');
  assert.equal(row.pageEnd(), undefined, 'and no error line');

  row.h.render({ latest: pageOf(251, 300, 'c251').log, cursor: 'c251' });
  row.h.render();
  await flush();
  assert.equal(row.pending.length, 6, 'a third gap starts to read');
  row.h.render({ latest: pageOf(311, 360, 'c311').log, cursor: 'c311' });
  row.h.render();
  await flush();
  assert.equal(row.pending.length, 7, 'and the merged read replaces it');
  row.pending[6].reject(new Error('boom'));
  await flush();
  row.h.render();
  await flush();
  const kept = seq(row.shown());
  assert.deepEqual(kept.slice(0, 240), upto(240), 'a failed merged read keeps everything already shown');
  assert.deepEqual(kept.slice(-50), Array.from({ length: 50 }, (_, i) => 311 + i), 'plus the newest page');
  assert.ok(row.pageEnd().props.error, 'and offers one more read');
});

test('promoting the thread drops the pages read for its discussion phase', async (t) => {
  const row = harness(t, { latest: [entry(3, 'c'), entry(4, 'd')], cursor: 'disc', view: 'discussing' });
  row.click();
  await flush();
  row.pending[0].resolve({ log: [entry(1, 'a'), entry(2, 'b')], log_cursor: 'older' });
  await flush();
  assert.deepEqual(row.shown(), ['a', 'b', 'c', 'd']);

  row.h.render({ view: 'current', latest: [entry(9, 'build')], cursor: null });
  assert.deepEqual(row.shown(), ['build'], 'discussion lines read earlier are not mixed into the build log');
  assert.equal(row.pageEnd(), undefined, 'the new phase has no page behind it yet');
});

test('BoardIdea titles the discussion log by log_count and offers the older page', () => {
  const thread = {
    name: '线', status: 'discussing', kind: 'main', log: [entry(1, 'x')], log_count: 120, log_cursor: 'c',
    plan: [], branches: [], orders: [],
  };
  const html = renderToStaticMarkup(React.createElement(load('board/BoardIdea.jsx'), { thread }));
  assert.match(html, /讨论日志 · 120 条/);
  assert.match(html, /更早的日志/);
  const bare = renderToStaticMarkup(React.createElement(load('board/BoardIdea.jsx'), {
    thread: { ...thread, log_count: undefined, log_cursor: null },
  }));
  assert.match(bare, /讨论日志 · 1 条/, 'without log_count the title counts the lines it has');
  assert.doesNotMatch(bare, /更早的日志/);
});