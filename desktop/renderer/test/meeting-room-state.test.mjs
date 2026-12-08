import test from 'node:test';
import assert from 'node:assert/strict';
import { createMeetingRoomState } from '../src/meetingRoomState.js';

const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const room = (id, extra = {}) => ({ id, topic: id, members: ['mouse-a', 'mouse-b'], status: 'open', closing: null, nextSpeaker: 'mouse-a', conclusion: null, archiveFile: null, ...extra });
function fixture(t) {
  let meetings = [room('a'), room('b')], handler;
  const calls = [], states = [];
  const client = { api: async (route, options) => {
    calls.push({ route, options });
    if (handler) { const reply = handler(route, options); if (reply !== undefined) return reply; }
    if (route === '/api/meetings') return { meetings };
    if (route.endsWith('/history?limit=200')) return { messages: [{ id: route, content: route }] };
    return { ok: true };
  } };
  const store = createMeetingRoomState(client, state => states.push(state));
  t.after(() => store.close());
  return { store, calls, states, state: store.snapshot, handle: fn => { handler = fn; }, rooms: value => { meetings = value; }, async open(id = 'a') { store.select(id); store.setReady(true); await flush(); } };
}

test('meeting state has no room stream; reads list and selected latest 200 only when connected', async t => {
  const h = fixture(t); h.store.select('a'); await flush(); assert.equal(h.calls.length, 0);
  await h.open();
  assert.deepEqual(h.calls.map(call => call.route), ['/api/meetings', '/api/meetings/a/history?limit=200']);
  assert.equal(h.state().listLoaded, true); assert.equal(h.state().historyLoaded, true);
});

test('switching room discards late old history, keeps drafts separate, closing page invalidates it', async t => {
  const h = fixture(t), a = deferred(), b = deferred();
  h.handle(route => route.includes('/a/history') ? a.promise : route.includes('/b/history') ? b.promise : undefined);
  await h.open(); h.store.setDraft('A draft'); h.store.select('b'); h.store.setDraft('B draft'); await flush();
  a.resolve({ messages: [{ id: 'old-a' }] }); await flush();
  assert.equal(h.state().selected, 'b'); assert.deepEqual(h.state().messages, []); assert.equal(h.state().draft, 'B draft');
  h.store.select(null); b.resolve({ messages: [{ id: 'old-b' }] }); await flush();
  assert.deepEqual(h.state().messages, []); assert.equal(h.state().historyReading, false);
  h.store.select('a'); assert.equal(h.state().draft, 'A draft');
});

test('a late first visit cannot replace the current history after returning to the same meeting', async t => {
  const h = fixture(t), first = deferred(), returning = deferred();
  let visits = 0;
  h.handle(route => route.includes('/a/history') ? (++visits === 1 ? first.promise : returning.promise) : undefined);
  await h.open('a'); h.store.select('b'); await flush();
  assert.equal(h.state().messages[0].id, '/api/meetings/b/history?limit=200');
  h.store.select('a'); await flush();
  returning.resolve({ messages: [{ id: 'current-a' }] }); await flush();
  assert.equal(h.state().messages[0].id, 'current-a');
  first.resolve({ messages: [{ id: 'old-a' }] }); await flush();
  assert.equal(visits, 2);
  assert.equal(h.state().messages[0].id, 'current-a');
  assert.equal(h.state().historyReading, false);
});

test('same-room notifications during reads queue exactly one serial reread per resource', async t => {
  const h = fixture(t), list = deferred(), history = deferred(); let listReads = 0, historyReads = 0;
  h.handle(route => { if (route === '/api/meetings' && ++listReads === 1) return list.promise; if (route.includes('/history') && ++historyReads === 1) return history.promise; });
  await h.open(); h.store.notify(['a']); h.store.notify(['a']); await flush();
  assert.equal(listReads, 1); assert.equal(historyReads, 1);
  list.resolve({ meetings: [room('a')] }); history.resolve({ messages: [{ id: 'first' }] }); await flush();
  assert.equal(listReads, 2); assert.equal(historyReads, 2); assert.notEqual(h.state().messages[0].id, 'first');
});

test('other-room notifications only reread list; current-room notifications reread both', async t => {
  const h = fixture(t); await h.open(); h.calls.length = 0;
  h.store.notify(['b']); await flush(); assert.deepEqual(h.calls.map(call => call.route), ['/api/meetings']);
  h.calls.length = 0; h.store.notify(['a']); await flush();
  assert.deepEqual(h.calls.map(call => call.route), ['/api/meetings', '/api/meetings/a/history?limit=200']);
});

test('disconnect retains drafts and history, disables writes, reconnect rereads both', async t => {
  const h = fixture(t); await h.open(); h.store.setDraft('keep'); const messages = h.state().messages;
  h.store.setReady(false); h.calls.length = 0;
  assert.equal(await h.store.send(), false); assert.equal(await h.store.pause(), false);
  assert.equal(h.state().messages, messages); assert.equal(h.state().draft, 'keep');
  h.store.setReady(true); await flush(); assert.equal(h.calls.length, 2);
});

test('list and history failures preserve prior data, are distinct from empty, retry clears errors', async t => {
  const h = fixture(t); await h.open(); const old = h.state();
  h.handle(() => Promise.reject(new Error('read failed'))); await h.store.refresh();
  assert.equal(h.state().meetings, old.meetings); assert.equal(h.state().messages, old.messages);
  assert.equal(h.state().listError, 'read failed'); assert.equal(h.state().historyError, 'read failed');
  h.handle(undefined); await h.store.refresh(); assert.equal(h.state().listError, ''); assert.equal(h.state().historyError, '');
});

test('first read failure never claims loaded or empty success', async t => {
  const h = fixture(t); h.handle(() => Promise.reject(new Error('offline'))); await h.open();
  assert.equal(h.state().listLoaded, false); assert.equal(h.state().historyLoaded, false);
  assert.equal(h.state().listError, 'offline'); assert.equal(h.state().historyError, 'offline');
});

test('send has a synchronous lock, failure retains text without retry, success preserves newer draft', async t => {
  const h = fixture(t), send = deferred(); await h.open();
  h.handle((route, options) => options?.method === 'POST' ? send.promise : undefined);
  h.store.setDraft('first'); const first = h.store.send(), duplicate = h.store.send();
  assert.equal(h.calls.filter(call => call.route.endsWith('/chat')).length, 1); assert.equal(await duplicate, false);
  send.reject(new Error('no permission')); assert.equal(await first, false); await flush();
  assert.equal(h.state().draft, 'first'); assert.match(h.state().actionError, /没发出去.*no permission/);
  assert.equal(h.calls.filter(call => call.route.endsWith('/chat')).length, 1);
  const retry = deferred(); h.handle((route, options) => options?.method === 'POST' ? retry.promise : undefined);
  const second = h.store.send(); h.store.setDraft('new text'); retry.resolve({ ok: true }); await second;
  assert.equal(h.state().draft, 'new text'); assert.equal(h.state().actionError, '');
});

test('late send result never clears another room draft or shows errors in it', async t => {
  const h = fixture(t), send = deferred(); await h.open();
  h.handle((route, options) => options?.method === 'POST' ? send.promise : undefined);
  h.store.setDraft('a text'); const result = h.store.send(); h.store.select('b'); h.store.setDraft('b text');
  send.reject(new Error('a failed')); await result;
  assert.equal(h.state().draft, 'b text'); assert.equal(h.state().actionError, '');
  h.store.select('a'); assert.equal(h.state().draft, 'a text'); assert.match(h.state().actionError, /a failed/);
});

test('late successful send never publishes its cleared draft into the currently selected room', async t => {
  const h = fixture(t), held = deferred(); await h.open();
  h.handle(route => route.endsWith('/chat') ? held.promise : undefined);
  h.store.setDraft('a text'); const sending = h.store.send(); h.store.select('b'); h.store.setDraft('b text');
  const since = h.states.length; held.resolve({ ok: true }); assert.equal(await sending, true);
  assert.equal(h.state().selected, 'b'); assert.equal(h.state().draft, 'b text');
  assert.ok(h.states.slice(since).every(state => state.selected !== 'b' || state.draft === 'b text'));
  h.store.select('a'); assert.equal(h.state().draft, ''); assert.equal(h.state().pending, '');
});

for (const fails of [false, true]) test(`in-flight send remains pending across invalidation and reconnect until ${fails ? 'failure' : 'success'}`, async t => {
  const h = fixture(t), held = deferred(); await h.open(); h.store.setDraft('keep until receipt');
  h.handle(route => route.endsWith('/chat') ? held.promise : undefined);
  const sending = h.store.send(); h.store.invalidate(); assert.equal(h.state().pending, 'chat');
  h.store.setReady(true); await flush(); assert.equal(h.state().pending, 'chat');
  const duplicate = h.store.send(); assert.equal(h.calls.filter(call => call.route.endsWith('/chat')).length, 1); assert.equal(await duplicate, false);
  if (fails) held.reject(new Error('receipt refused')); else held.resolve({ ok: true });
  assert.equal(await sending, !fails); assert.equal(h.state().pending, '');
  assert.equal(h.state().draft, fails ? 'keep until receipt' : '');
  if (fails) assert.match(h.state().actionError, /没发出去：receipt refused/); else assert.equal(h.state().actionError, '');
});

test('reactivating a device reads its selected history only after activation', async t => {
  const h = fixture(t); await h.open(); h.store.setActive(false); h.calls.length = 0;
  h.store.notify(['a']); await flush(); assert.deepEqual(h.calls.map(call => call.route), ['/api/meetings']);
  h.calls.length = 0; h.store.setActive(true); await flush();
  assert.deepEqual(h.calls.map(call => call.route), ['/api/meetings', '/api/meetings/a/history?limit=200']);
});

test('finish writes scribe once, keeps failed choice owner alive, handles already-closing by refreshing', async t => {
  const h = fixture(t), close = deferred(); await h.open();
  h.handle((route, options) => options?.method === 'POST' ? close.promise : undefined);
  const first = h.store.finish('mouse-b'), duplicate = h.store.finish('mouse-b');
  assert.equal(h.calls.filter(call => call.route.endsWith('/close')).length, 1); assert.equal(await duplicate, false);
  assert.deepEqual(h.calls.at(-1).options.body, { scribe: 'mouse-b' });
  close.reject(new Error('scribe unavailable')); assert.equal(await first, false);
  assert.equal(h.state().actionError, 'scribe unavailable'); assert.equal(h.state().pending, '');
  h.rooms([room('a', { status: 'paused', closing: { scribe: 'mouse-b', since: 'now' } })]);
  h.handle((route, options) => options?.method === 'POST' ? Promise.reject(Object.assign(new Error('already closing'), { status: 409, code: 'meeting_closing' })) : undefined);
  await h.store.finish('mouse-b'); assert.equal(h.state().actionError, ''); assert.equal(h.state().meetings[0].closing.scribe, 'mouse-b');
  const count = h.calls.length; assert.equal(await h.store.finish('mouse-b'), false); assert.equal(await h.store.pause(), false); assert.equal(h.calls.length, count);
});

test('created room opening failure enters the existing room and never creates another room', async t => {
  const h = fixture(t); await h.open(); h.calls.length = 0;
  h.rooms([room('new')]); h.handle(route => route.endsWith('/chat') ? Promise.reject(new Error('send failed')) : undefined);
  assert.equal(await h.store.enterCreated(room('new'), 'opening'), 'new');
  assert.equal(h.state().selected, 'new'); assert.equal(h.state().draft, 'opening'); assert.match(h.state().actionError, /没发出去/);
  assert.equal(h.calls.filter(call => call.route === '/api/meetings' && call.options?.method === 'POST').length, 0);
  h.handle(undefined); assert.equal(await h.store.send(), true); assert.equal(h.state().draft, '');
});

test('member failure leaves roster unchanged; URLs encode identifiers', async t => {
  const h = fixture(t); await h.open(); const before = h.state().meetings;
  h.handle((route, options) => options?.method ? Promise.reject(new Error('not allowed')) : undefined);
  assert.equal(await h.store.addMember('mouse-c'), false); assert.equal(h.state().meetings, before);
  assert.equal(await h.store.removeMember('side/a b'), false); assert.equal(h.calls.at(-1).route, '/api/meetings/a/members/side%2Fa%20b');
});

test('inactive-device successful write clears the confirmed draft and publishes it before returning', async t => {
  const h = fixture(t), held = deferred(); await h.open(); h.store.setDraft('confirmed');
  h.handle(route => route.endsWith('/chat') ? held.promise : undefined);
  const sending = h.store.send(); h.store.setActive(false); h.calls.length = 0;
  held.resolve({ ok: true }); assert.equal(await sending, true);
  assert.equal(h.states.at(-1).draft, ''); assert.equal(h.states.at(-1).pending, '');
  assert.deepEqual(h.calls.map(call => call.route), ['/api/meetings']);
  h.store.setActive(true); await flush(); assert.equal(h.state().pending, ''); assert.equal(h.state().draft, '');
});

test('inactive-device failed write keeps text and publishes failure that remains on return', async t => {
  const h = fixture(t), held = deferred(); await h.open(); h.store.setDraft('keep on failure');
  h.handle(route => route.endsWith('/chat') ? held.promise : undefined);
  const sending = h.store.send(); h.store.setActive(false); held.reject(new Error('server refused'));
  assert.equal(await sending, false); assert.match(h.states.at(-1).actionError, /没发出去：server refused/);
  h.store.setActive(true); await flush(); assert.equal(h.state().draft, 'keep on failure');
  assert.match(h.state().actionError, /没发出去：server refused/); assert.equal(h.state().pending, '');
});

test('inactive connected device reads and updates its own list, never history or writes', async t => {
  const h = fixture(t), other = fixture(t); await other.open('b');
  h.store.setActive(false); h.store.select('a'); h.store.setReady(true); await flush();
  assert.deepEqual(h.calls.map(call => call.route), ['/api/meetings']); assert.equal(h.state().listLoaded, true);
  h.rooms([room('a', { status: 'ended' })]); h.store.notify(['a']); await flush();
  assert.deepEqual(h.calls.map(call => call.route), ['/api/meetings', '/api/meetings']);
  assert.equal(h.state().meetings[0].status, 'ended'); assert.equal(other.state().meetings[0].status, 'open');
  h.store.setDraft('inactive'); assert.equal(await h.store.send(), false); assert.equal(await h.store.pause(), false); assert.equal(await h.store.finish('mouse-a'), false);
  assert.equal(h.calls.length, 2); assert.deepEqual(h.state().messages, []);
  h.store.setReady(false); h.rooms([]); h.store.notify(['a']); await h.store.refresh();
  assert.equal(h.calls.length, 2); assert.equal(h.state().meetings[0].status, 'ended');
});

test('deactivation accepts its own late list but discards late history', async t => {
  const h = fixture(t), list = deferred(), history = deferred();
  h.handle(route => route === '/api/meetings' ? list.promise : history.promise);
  await h.open(); h.store.setActive(false); assert.equal(h.state().listReading, true);
  list.resolve({ meetings: [room('a', { status: 'ended' })] }); history.resolve({ messages: [{ id: 'old' }] }); await flush();
  assert.equal(h.state().meetings[0].status, 'ended'); assert.equal(h.state().listReading, false); assert.deepEqual(h.state().messages, []);
});

test('connection invalidation does not discard write receipts or clear newer text; disposal does', async t => {
  const h = fixture(t), held = deferred(); await h.open(); h.store.setDraft('first');
  h.handle(route => route.endsWith('/chat') ? held.promise : undefined);
  const sending = h.store.send(); h.store.invalidate(); h.store.setDraft('newer');
  held.resolve({ ok: true }); assert.equal(await sending, true); assert.equal(h.state().draft, 'newer');
  h.store.setReady(true); await flush(); const late = deferred();
  h.handle(route => route.endsWith('/chat') ? late.promise : undefined);
  const second = h.store.send(); h.store.close(); const count = h.states.length;
  late.reject(new Error('disposed')); assert.equal(await second, false); assert.equal(h.states.length, count);
});

test('device invalidation and disposal reject late results; stores do not cross devices', async t => {
  const h = fixture(t), other = fixture(t), late = deferred();
  h.handle(() => late.promise); await h.open(); await other.open('b');
  h.store.invalidate(); late.resolve({ meetings: [room('stale')], messages: [{ id: 'stale' }] }); await flush();
  assert.deepEqual(h.state().meetings, []); assert.deepEqual(h.state().messages, []); assert.equal(h.state().connected, false);
  assert.equal(other.state().selected, 'b');
  const count = other.states.length; other.store.close(); await other.store.refresh(); assert.equal(other.states.length, count);
});

test('rename targets the context room rather than selection and applies the server receipt without changing history or drafts', async t => {
  const h = fixture(t); h.rooms([room('a'), room('b/space name')]); await h.open('a'); h.store.setDraft('A draft');
  const messages = h.state().messages, renamed = room('b/space name', { topic: '新会议名' });
  h.handle((_route, options) => options?.method === 'PATCH' ? { meeting: renamed } : undefined);
  h.calls.length = 0; assert.equal(await h.store.rename('b/space name', '新会议名'), renamed);
  assert.deepEqual(h.calls, [{ route: '/api/meetings/b%2Fspace%20name', options: { method: 'PATCH', body: { topic: '新会议名' } } }]);
  assert.equal(h.state().meetings[1], renamed); assert.equal(h.state().meetings[0].topic, 'a');
  assert.equal(h.state().selected, 'a'); assert.equal(h.state().draft, 'A draft'); assert.equal(h.state().messages, messages);
});

for (const status of [409, 500]) test(`rename HTTP ${status} preserves the original list and propagates failure to the dialog`, async t => {
  const h = fixture(t); await h.open(); const before = h.state().meetings;
  const error = Object.assign(new Error(status === 409 ? 'meeting_archived' : 'disk failed'), { status });
  h.handle((_route, options) => options?.method === 'PATCH' ? Promise.reject(error) : undefined);
  await assert.rejects(h.store.rename('b', '未保存'), value => value === error);
  assert.equal(h.state().meetings, before); assert.equal(h.state().selected, 'a');
});

test('an older list read cannot overwrite the successful rename or leave listReading stuck', async t => {
  const h = fixture(t), held = deferred(); await h.open();
  h.handle((route, options) => route === '/api/meetings' ? held.promise : options?.method === 'PATCH' ? { meeting: room('b', { topic: '新名字' }) } : undefined);
  const reading = h.store.readList(); await flush(); assert.equal(h.state().listReading, true);
  await h.store.rename('b', '新名字'); assert.equal(h.state().listReading, false);
  held.resolve({ meetings: [room('a'), room('b')] }); await reading;
  assert.equal(h.state().meetings[1].topic, '新名字'); assert.equal(h.state().listReading, false);
});

for (const invalidate of ['invalidate', 'close']) test(`${invalidate} rejects a late rename receipt without publishing into another device`, async t => {
  const h = fixture(t), other = fixture(t), held = deferred(); await h.open(); await other.open();
  h.handle((_route, options) => options?.method === 'PATCH' ? held.promise : undefined);
  const pending = h.store.rename('b', '迟到名字'); h.store[invalidate](); const before = h.state().meetings;
  held.resolve({ meeting: room('b', { topic: '迟到名字' }) }); await assert.rejects(pending, /连接已改变/);
  assert.equal(h.state().meetings, before); assert.equal(other.state().meetings[1].topic, 'b');
});

const historyPage = (first, last, older) => ({ messages: Array.from({ length: last - first + 1 }, (_, i) => ({ id: first + i, content: String(first + i) })), older, meeting: room('a') });

test('history prepends encoded pages, retains rows on failure and latest refresh preserves the older pages', async t => {
  const h = fixture(t); let latest = historyPage(251, 450, 'older/251'), older = historyPage(51, 250, 'older/51');
  h.handle(route => route.includes('/a/history') ? route.includes('&before=') ? older : latest : undefined);
  await h.open(); const before = h.state().messages;
  older = Promise.reject(new Error('older failed')); older.catch(() => {});
  const failed = h.store.readOlder(); assert.equal(h.state().paging.reading, true);
  await failed; assert.equal(h.state().messages, before); assert.equal(h.state().paging.failed, true);
  assert.equal(h.calls.at(-1).route, '/api/meetings/a/history?limit=200&before=older%2F251');
  older = historyPage(51, 250, 'older/51'); await h.store.readOlder();
  assert.deepEqual(h.state().messages.map(row => row.id), Array.from({ length: 400 }, (_, i) => i + 51));
  latest = historyPage(252, 451, 'latest/252'); await h.store.readHistory();
  assert.equal(h.state().messages[0].id, 51); assert.equal(h.state().messages.at(-1).id, 451); assert.equal(h.state().paging.older, 'older/51');
  older = historyPage(1, 50, null); await h.store.readOlder();
  assert.equal(h.state().messages.length, 451); assert.equal(h.state().paging.older, null); assert.equal(h.state().paging.failed, false);
});

for (const scenario of ['room return', 'reconnect replacement', 'trimmed seam']) for (const fails of [false, true]) {
  test(`late older ${fails ? 'failure' : 'success'} is discarded after ${scenario}`, async t => {
    const h = fixture(t), pending = deferred(); let latest = historyPage(1801, 2000, 'older'), older;
    h.handle(route => route.includes('/a/history') ? route.includes('&before=') ? older : latest : undefined);
    await h.open();
    if (scenario === 'trimmed seam') {
      for (const start of [1601, 1401, 1201, 1001]) { older = historyPage(start, start + 199, `before-${start}`); await h.store.readOlder(); }
      assert.equal(h.state().messages.length, 1000); assert.equal(h.state().messages[0].id, 1001);
    }
    older = pending.promise; const reading = h.store.readOlder(); await flush();
    assert.equal(h.calls.filter(call => call.route.includes('&before=')).length, scenario === 'trimmed seam' ? 5 : 1, 'the old page is genuinely in flight');
    if (scenario === 'room return') { h.store.select('b'); await flush(); h.store.select('a'); await flush(); }
    else if (scenario === 'reconnect replacement') { latest = historyPage(4001, 4200, 'replacement'); h.store.invalidate(); h.store.setReady(true); await flush(); }
    else {
      latest = historyPage(1802, 2001, 'fresh'); await h.store.readHistory();
      assert.equal(h.state().messages[0].id, 1201); assert.equal(h.state().paging.reading, true);
    }
    const expected = h.state().messages;
    if (fails) pending.reject(new Error('late page failed')); else pending.resolve(historyPage(801, 1000, 'too-old'));
    await reading;
    assert.equal(h.state().messages, expected); assert.equal(h.state().paging.reading, false); assert.equal(h.state().paging.failed, false);
  });
}

test('history metadata remains authoritative after its room leaves the list first page', async t => {
  const h = fixture(t), authority = room('a', { topic: 'From history', status: 'ended' });
  h.rooms([room('b')]); h.handle(route => route.includes('/a/history') ? { ...historyPage(1, 2, null), meeting: authority } : undefined);
  await h.open(); assert.equal(h.state().meetings.some(item => item.id === 'a'), false); assert.equal(h.state().room, authority);
  h.rooms([]); await h.store.readList(); assert.equal(h.state().room, authority);
});

test('history started before a rename cannot overwrite its new room name', async t => {
  const h = fixture(t), old = deferred(), renamed = room('a', { topic: 'Renamed' });
  h.handle((route, options) => route.includes('/a/history') ? old.promise : options?.method === 'PATCH' ? { meeting: renamed } : undefined);
  await h.open(); await h.store.rename('a', 'Renamed');
  assert.equal(h.state().room, renamed); assert.equal(h.state().meetings[0], renamed);
  old.resolve({ ...historyPage(1, 2, null), meeting: room('a') }); await flush();
  assert.equal(h.state().room, renamed); assert.equal(h.state().meetings[0], renamed); assert.equal(h.state().historyReading, false);
});

const endedRooms = Array.from({ length: 120 }, (_, index) => room(`ended-${120 - index}`, { status: 'ended' }));

test('ended list pages retain the server total and refresh replaces the paged collection', async t => {
  const h = fixture(t);
  h.handle(route => route === '/api/meetings' ? { meetings: [room('a'), ...endedRooms.slice(0, 50)], nextCursor: 'page/2', endedTotal: 120 }
    : route === '/api/meetings?cursor=page%2F2' ? { meetings: endedRooms.slice(50, 100), nextCursor: 'page/3', endedTotal: 120 }
      : route === '/api/meetings?cursor=page%2F3' ? { meetings: endedRooms.slice(100), nextCursor: null, endedTotal: 120 } : undefined);
  await h.open(); assert.equal(h.state().meetings.length, 51); assert.equal(h.state().endedTotal, 120);
  await h.store.readMoreMeetings(); assert.equal(h.state().meetings.length, 101);
  await h.store.readMoreMeetings(); assert.equal(h.state().meetings.length, 121); assert.equal(h.state().listNextCursor, null);
  const count = h.calls.length; await h.store.readMoreMeetings(); assert.equal(h.calls.length, count);
  h.store.notify(['other']); await flush(); assert.equal(h.state().meetings.length, 51); assert.equal(h.state().listNextCursor, 'page/2');
});

for (const trigger of ['notification', 'reconnect']) test(`late ended page cannot append after ${trigger} resets the first page`, async t => {
  const h = fixture(t), pending = deferred();
  h.handle(route => route === '/api/meetings' ? { meetings: endedRooms.slice(0, 50), nextCursor: 'next', endedTotal: 120 }
    : route === '/api/meetings?cursor=next' ? pending.promise : undefined);
  await h.open(); const reading = h.store.readMoreMeetings(); await flush(); assert.equal(h.state().listMoreReading, true);
  if (trigger === 'notification') h.store.notify(['other']); else { h.store.invalidate(); h.store.setReady(true); }
  await flush(); const expected = h.state().meetings;
  pending.resolve({ meetings: endedRooms.slice(50, 100), nextCursor: 'last', endedTotal: 120 }); await reading;
  assert.equal(h.state().meetings, expected); assert.equal(h.state().meetings.length, 50); assert.equal(h.state().listMoreReading, false);
});

test('unread and failed first history keep the listed room available until history supplies authority', async t => {
  const h = fixture(t), pending = deferred();
  h.handle(route => route.includes('/a/history') ? pending.promise : undefined);
  await h.open(); assert.equal(h.state().listLoaded, true); assert.equal(h.state().historyReading, true);
  assert.equal(h.state().room, undefined); assert.equal(h.state().meetings[0].id, 'a');
  pending.reject(new Error('history unavailable')); await flush();
  assert.equal(h.state().room, undefined); assert.equal(h.state().historyError, 'history unavailable');
  const authority = room('a', { topic: 'From history' });
  h.handle(route => route.includes('/a/history') ? { messages: [], older: null, meeting: authority } : undefined);
  await h.store.readHistory(); h.rooms([]); await h.store.readList();
  assert.equal(h.state().room, authority); assert.equal(h.state().historyError, '');
});

test('a confirmed missing room does not fall back to a stale listed room', async t => {
  const h = fixture(t);
  h.handle(route => route.includes('/a/history') ? Promise.reject(Object.assign(new Error('meeting_not_found'), { status: 404 })) : undefined);
  await h.open(); assert.equal(h.state().meetings[0].id, 'a'); assert.equal(h.state().room, null);
  assert.equal(h.state().historyError, 'meeting_not_found'); assert.equal(h.state().historyLoaded, false);
});

test('old backend lacks paging keys: history is unsupported, while the whole list and ended count remain usable', async t => {
  const h = fixture(t); h.rooms([room('a'), ...endedRooms]); await h.open();
  assert.equal(h.state().paging.unsupported, true); assert.equal(h.state().room, undefined);
  assert.equal(h.state().endedTotal, 120); assert.equal(h.state().meetings.length, 121);
  const count = h.calls.length; await h.store.readOlder(); await h.store.readMoreMeetings(); assert.equal(h.calls.length, count);
});
