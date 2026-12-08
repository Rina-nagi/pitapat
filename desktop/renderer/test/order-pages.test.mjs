import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeOrderRows, orderTimelineReader } from '../src/orderPages.js';

const row = (id, status, updated_at = '2026-01-01T00:00:00Z') => ({ id, status, created_at: updated_at, updated_at });

function timelineServer() {
  const all = Array.from({ length: 120 }, (_, at) => ({ status: 'draft', ts: 't', comment: `e${at + 1}` }));
  const asked = [];
  const api = async url => {
    asked.push(url);
    const cursor = new URL(url, 'http://x').searchParams.get('timeline_cursor');
    const end = cursor === null ? all.length : Number(cursor);
    const start = Math.max(0, end - 50);
    return {
      timeline: all.slice(start, end),
      timeline_count: all.length,
      timeline_cursor: start > 0 ? String(start) : null,
    };
  };
  return { api, asked };
}

test('the first older timeline page keeps its absolute indices and its next cursor', async () => {
  const { api } = timelineServer();
  const firstPage = { cursor: '70', count: 120, length: 50 };
  const readPage = orderTimelineReader(api, 'APP-1', () => firstPage);

  const second = await readPage('70');
  assert.deepEqual(second.rows.map(entry => entry.id), Array.from({ length: 50 }, (_, at) => 20 + at), 'absolute index 20 is the oldest line of this page');
  assert.deepEqual(second.rows.map(entry => entry.comment), Array.from({ length: 50 }, (_, at) => `e${21 + at}`));
  assert.equal(second.nextCursor, '20', 'the first older page still offers the rest');

  const third = await readPage('20');
  assert.deepEqual(third.rows.map(entry => entry.id), Array.from({ length: 20 }, (_, at) => at));
  assert.deepEqual(third.rows.map(entry => entry.comment), Array.from({ length: 20 }, (_, at) => `e${1 + at}`),
    'the oldest twenty are reachable');
  assert.equal(third.nextCursor, null);
});

test('order rows merge only the events the current filter would show, and wait for the first page', () => {
  const latest = { 'APP-1': row('APP-1', 'closed', '2026-01-02T00:00:00Z'), 'APP-2': row('APP-2', 'draft', '2026-01-03T00:00:00Z') };
  const ids = rows => rows.map(entry => entry.id);

  assert.deepEqual(mergeOrderRows([], latest, { q: '', status: 'All', ready: false }), [],
    'before the first page lands the resident copy does not stand in for the list');

  const shown = mergeOrderRows([row('APP-1', 'in_progress')], latest, { q: '', status: 'in_progress', ready: true });
  assert.deepEqual(ids(shown), [], 'an order that closed drops out of the in-progress filter');

  const all = mergeOrderRows([row('APP-1', 'in_progress')], latest, { q: '', status: 'All', ready: true });
  assert.deepEqual(ids(all), ['APP-2', 'APP-1'], 'the newer draft sits above the page');
  assert.equal(all.find(entry => entry.id === 'APP-1').status, 'closed', 'the unfiltered list still shows the event');

  const injected = mergeOrderRows([row('APP-9', 'draft', '2026-01-01T00:00:00Z')], latest, { q: '', status: 'draft', ready: true });
  assert.deepEqual(ids(injected), ['APP-2', 'APP-9'], 'a new draft arrived after the page and sits above it');

  const searching = mergeOrderRows([row('APP-9', 'draft', '2026-01-01T00:00:00Z')], latest, { q: 'x', status: 'draft', ready: true });
  assert.deepEqual(ids(searching), ['APP-9'], 'a search does not grow by itself');

  const other = mergeOrderRows([row('APP-9', 'draft', '2026-01-01T00:00:00Z')], latest, { q: '', status: 'submitted', ready: true });
  assert.deepEqual(ids(other), [], 'with no row left and nothing matching, the filter shows nothing');
});

test('the page that just arrived outranks an older event for the same order', () => {
  const page = [row('APP-1', 'closed', '2026-01-05T00:00:00Z')];
  const stale = { 'APP-1': row('APP-1', 'in_progress', '2026-01-02T00:00:00Z') };
  const shown = mergeOrderRows(page, stale, { q: '', status: 'All', ready: true });
  assert.equal(shown[0].status, 'closed', 'a stale event cannot paint over the page it already lost to');
  assert.equal(mergeOrderRows(page, stale, { q: 'APP', status: 'All', ready: true })[0].status, 'closed',
    'a search result is not repainted by an older event either');
  assert.equal(mergeOrderRows(page, { 'APP-1': row('APP-1', 'closed', '2026-01-06T00:00:00Z') }, { q: '', status: 'All', ready: true })[0].updated_at,
    '2026-01-06T00:00:00Z', 'a newer event still lands');
  assert.equal(mergeOrderRows(page, { 'APP-1': row('APP-1', 'in_progress', '2026-01-05T00:00:00Z') }, { q: '', status: 'All', ready: true })[0].status,
    'in_progress', 'the same second goes to the event');
  assert.deepEqual(mergeOrderRows([], stale, { q: '', status: 'All', ready: false }), [],
    'nothing is painted from the resident copy before the first page arrives');
});
