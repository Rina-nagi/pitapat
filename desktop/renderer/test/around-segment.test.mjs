import test from 'node:test';
import assert from 'node:assert/strict';
import { createAroundSegment, historyRoute } from '../src/aroundSegment.js';

const rows = Array.from({ length: 100 }, (_, index) => ({ id: index + 1, role: 'user', content: `第${index + 1}条`, ts: `2026-12-03T09:${String(index % 60).padStart(2, '0')}:00.000Z` }));

function fakeHistory(store = rows) {
  const calls = [];
  const api = async route => {
    const url = new URL(route, 'http://device');
    const query = Object.fromEntries(url.searchParams);
    calls.push(query);
    const limit = Number(query.limit);
    const index = id => store.findIndex(row => String(row.id) === id);
    if (query.around) {
      const at = index(query.around);
      if (at < 0) throw Object.assign(new Error('message_not_found'), { status: 404 });
      const start = Math.max(0, at - limit), end = Math.min(store.length, at + limit + 1);
      return { messages: store.slice(start, end), older: start > 0 ? String(store[start].id) : null, newer: end < store.length ? String(store[end - 1].id) : null, target: store[at].id };
    }
    if (query.before) {
      const at = index(query.before), start = Math.max(0, at - limit);
      return { messages: store.slice(start, at), older: start > 0 ? String(store[start].id) : null };
    }
    const at = index(query.after), end = Math.min(store.length, at + 1 + limit);
    return { messages: store.slice(at + 1, end), newer: end < store.length ? String(store[end - 1].id) : null };
  };
  return { api, calls };
}

const client = api => ({ api, revision: () => 0 });
const ids = snapshot => snapshot.rows.map(row => row.id);

test('a segment opens around the target and pages to both ends without repeats or gaps', async t => {
  const box = fakeHistory();
  const segment = createAroundSegment({ client: client(box.api), limit: 10 });
  t.after(segment.dispose);
  await segment.open({ kind: 'window', id: 'dm 1' }, 50);
  assert.equal(segment.snapshot(), segment.snapshot(), '没变时 snapshot 是同一个对象，不然 useSyncExternalStore 会一直重画');
  assert.deepEqual(ids(segment.snapshot()), Array.from({ length: 21 }, (_, index) => 40 + index));
  while (segment.snapshot().older) await segment.older();
  while (segment.snapshot().newer) await segment.newer();
  assert.deepEqual(ids(segment.snapshot()), rows.map(row => row.id));
  assert.equal(segment.snapshot().older, null);
  assert.equal(segment.snapshot().newer, null);
  assert.equal(box.calls[0].around, '50');
});

test('a retracted target and a window that cannot jump each come back as their own reason', async t => {
  const gone = createAroundSegment({ client: client(fakeHistory().api) });
  t.after(gone.dispose);
  await gone.open({ kind: 'window', id: 'dm' }, 999);
  assert.equal(gone.snapshot().failure, 'gone');
  const unsupported = createAroundSegment({ client: client(async () => { throw Object.assign(new Error('around_unsupported'), { status: 409 }); }) });
  t.after(unsupported.dispose);
  await unsupported.open({ kind: 'window', id: 'dm' }, 1);
  assert.equal(unsupported.snapshot().failure, 'unsupported');
  assert.equal(unsupported.snapshot().opening, false);
});

test('the three channels read their own history routes', () => {
  assert.equal(historyRoute({ kind: 'window', id: 'dm/1' }), '/api/agent/dm%2F1/history');
  assert.equal(historyRoute({ kind: 'group' }), '/api/group/history');
  assert.equal(historyRoute({ kind: 'meeting', id: 'm 1' }), '/api/meetings/m%201/history');
});

function gate() {
  const pending = [];
  const api = (route, { signal } = {}) => new Promise((resolve, reject) => {
    pending.push({ query: Object.fromEntries(new URL(route, 'http://x').searchParams), resolve, reject });
    signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  return { api, pending };
}

test('late replies: another result, another window or a retraction reopening the segment drops the around still on the way', async t => {
  const box = gate();
  const segment = createAroundSegment({ client: client(box.api) });
  t.after(segment.dispose);
  const cases = [
    ['another result', () => segment.open({ kind: 'window', id: 'a' }, 7)],
    ['another window', () => segment.open({ kind: 'window', id: 'b' }, 3)],
    ['retraction', () => segment.open({ kind: 'window', id: 'a' }, 5, 1)],
    ['back to latest', () => segment.close()],
  ];
  for (const [name, change] of cases) {
    box.pending.length = 0;
    void segment.open({ kind: 'window', id: 'a' }, 5);
    const old = box.pending[0];
    change();
    old.resolve({ messages: [{ id: 'old' }], older: 'o', newer: 'n', target: 5 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ids(segment.snapshot()).includes('old'), false, name);
    assert.equal(segment.snapshot().older, null, name);
  }
});

test('late replies: an older page that lands after the segment moved elsewhere is not stitched on', async t => {
  const box = gate();
  const segment = createAroundSegment({ client: client(box.api) });
  t.after(segment.dispose);
  const opened = segment.open({ kind: 'window', id: 'a' }, 5);
  box.pending[0].resolve({ messages: [{ id: 4 }, { id: 5 }, { id: 6 }], older: '4', newer: '6', target: 5 });
  await opened;
  void segment.older();
  const older = box.pending[1];
  void segment.open({ kind: 'window', id: 'a' }, 60);
  older.resolve({ messages: [{ id: 1 }, { id: 2 }, { id: 3 }], older: null });
  box.pending[2].resolve({ messages: [{ id: 59 }, { id: 60 }], older: '59', newer: null, target: 60 });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(ids(segment.snapshot()), [59, 60]);
});
