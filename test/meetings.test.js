const test = require('node:test');
const cleanupDirs = [];
test.after(() => {
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createFakeProcess: fakeClaudeProcess } = require('./fixtures/pi-fixture');
const { open } = require('../src/db');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { createDispatcher } = require('../src/lib/dispatch');
const { GroupHub } = require('../src/lib/group-hub');
const { buildIdentity } = require('../src/lib/identity');
const { MeetingService, SKIP_REPLY, END_MARKER } = require('../src/lib/meeting-service');
const { build } = require('../src/server');
const { normalizeAgent } = require('../src/config');

function waitFor(predicate) {
  return new Promise((resolve, reject) => {
    let tries = 200;
    const check = () => {
      if (predicate()) return resolve();
      if (--tries === 0) return reject(new Error('condition did not become true'));
      return setImmediate(check);
    };
    check();
  });
}

function fakeClosingClock() {
  let now = 0;
  const timers = new Map();
  return {
    setTimeout(fn, delay) {
      const timer = { at: now + delay };
      timers.set(timer, fn);
      return timer;
    },
    clearTimeout(timer) { timers.delete(timer); },
    advance(milliseconds) {
      now += milliseconds;
      for (const [timer, fn] of [...timers]) {
        if (timer.at <= now) {
          timers.delete(timer);
          fn();
        }
      }
    },
    pending() { return timers.size; },
  };
}

function fixture(t, deliverTo, { closingClock, logbook } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-meeting-'));
  const store = open(path.join(dir, 'test.db'));
  const agents = [
    { id: 'alpha', displayName: 'Alpha', transport: 'local', model: 'a' },
    { id: 'beta', displayName: 'Beta', transport: 'remote', model: 'b' },
    { id: 'terminal', displayName: 'Terminal', transport: 'terminal', model: 't' },
  ];
  const identity = buildIdentity(agents);
  const manager = { get: id => agents.find(agent => agent.id === id) || null };
  let id = 0;
  let tick = 0;
  const dispatcher = deliverTo ? {
    deliverTo: (member, prompt, options) => {
      if (options.onStart) options.onStart();
      return deliverTo(member, prompt, options);
    },
  } : { deliverTo };
  const requestEvents = [];
  const meetings = new MeetingService({
    store, identity, manager, dispatcher, meetingsDir: path.join(dir, 'archives'),
    now: () => new Date(Date.UTC(2026, 8, 25, 1, 0, tick++)),
    idFactory: () => `room-${++id}`,
    publishRequest: event => requestEvents.push(event),
    ...(closingClock ? { closingClock } : {}),
    ...(logbook ? { logbook } : {}),
  });
  t.after(() => {
    meetings.detach();
    store.close();
  });
  cleanupDirs.push(dir);
  return { meetings, store, dir, requestEvents, identity, manager };
}

test('meeting requests persist without waking members and approval starts the requester first', async (t) => {
  const calls = [];
  const { meetings, requestEvents } = fixture(t, async (id, prompt, options) => {
    calls.push({ id, prompt, options });
    return { text: SKIP_REPLY };
  });

  assert.throws(() => meetings.requestMeeting({
    topic: 'unknown member', requester: 'beta', members: ['missing'], reason: '',
  }), /unknown window/);
  const request = meetings.requestMeeting({
    topic: 'Original topic', requester: 'alpha', members: ['beta', 'beta'], reason: 'Need a decision.',
  });
  assert.deepEqual(request, {
    id: 'room-1', topic: 'Original topic', requester: 'alpha', members: ['alpha', 'beta'],
    reason: 'Need a decision.', status: 'pending', createdAt: '2026-09-25T01:00:00.000Z',
    resolvedAt: null, decisionReason: null, meetingId: null,
  });
  assert.equal(calls.length, 0, 'filing a request does not wake a member');
  assert.throws(() => meetings.requestMeeting({
    topic: 'Duplicate', requester: 'alpha', members: ['beta'], reason: '',
  }), /already have a pending meeting request/);

  const approved = meetings.approveMeetingRequest(request.id, {
    topic: 'Approved topic', members: [],
  });
  assert.equal(approved.request.status, 'approved');
  assert.equal(approved.request.meetingId, approved.room.id);
  assert.equal(approved.room.topic, 'Approved topic');
  assert.equal(approved.room.initiator, 'alpha');
  assert.deepEqual(approved.room.members, ['alpha']);
  assert.match(meetings.history(approved.room.id)[0].content, /Need a decision/);
  await waitFor(() => calls.length === 1);
  assert.equal(calls[0].id, 'alpha');
  assert.match(calls[0].prompt, /Topic: Approved topic/);
  assert.equal(calls[0].options.caller, 'meeting', 'a meeting turn names itself to the ledger');
  await waitFor(() => meetings.get(approved.room.id).status === 'paused');
  assert.deepEqual(meetings.listPendingMeetingRequests(), []);
  assert.deepEqual(
    requestEvents.filter(event => event.type === 'meeting_request')
      .map(event => [event.type, event.request.status]),
    [['meeting_request', 'pending'], ['meeting_request', 'approved']],
  );
});

test('rejecting a meeting request notifies only its requester and creates no room', async (t) => {
  const calls = [];
  const { meetings, requestEvents } = fixture(t, async (id, prompt, options) => {
    calls.push({ id, prompt, options });
    return { text: '' };
  });
  const request = meetings.requestMeeting({
    topic: 'Rejected topic', requester: 'beta', members: ['alpha'], reason: 'Please meet.',
  });
  const rejected = meetings.rejectMeetingRequest(request.id, 'Not this week.');
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.decisionReason, 'Not this week.');
  assert.equal(rejected.meetingId, null);
  assert.deepEqual(meetings.list(), []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, 'beta');
  assert.match(calls[0].prompt, /Not this week/);
  assert.equal(calls[0].options.source, `meeting-request:${request.id}:rejected`);
  assert.deepEqual(requestEvents.map(event => event.request.status), ['pending', 'rejected']);
});

test('meeting request approval rolls back the room and opening message on failure', (t) => {
  const { meetings, store, requestEvents } = fixture(t, async () => ({ text: SKIP_REPLY }));
  const request = meetings.requestMeeting({
    topic: 'Atomic approval', requester: 'alpha', members: ['beta'], reason: '',
  });
  const approve = store.meetingRequest.approve;
  store.meetingRequest.approve = { run: () => { throw new Error('forced approval failure'); } };
  assert.throws(() => meetings.approveMeetingRequest(request.id, {}), /forced approval failure/);
  store.meetingRequest.approve = approve;

  assert.equal(meetings.getMeetingRequest(request.id).status, 'pending');
  assert.deepEqual(meetings.list(), []);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM messages').get().count, 0);
  assert.equal(meetings.hubs.size, 0);
  assert.deepEqual(
    requestEvents.filter(event => event.type === 'meeting_request').map(event => event.request.status),
    ['pending'],
  );
  assert.equal(requestEvents.some(event => event.type === 'meeting_update'), false,
    'a rolled-back approval does not publish a phantom room');
});

test('pending meeting requests survive reopening the database', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-meeting-request-reopen-'));
  const dbPath = path.join(dir, 'test.db');
  const agents = [{ id: 'alpha', displayName: 'Alpha', transport: 'local', model: 'a' }];
  const identity = buildIdentity(agents);
  const manager = { get: id => agents.find(agent => agent.id === id) || null };
  let store = open(dbPath);
  let meetings = new MeetingService({
    store, identity, manager, dispatcher: { deliverTo() {} }, meetingsDir: path.join(dir, 'archives'),
    now: () => new Date('2026-09-25T01:00:00.000Z'), idFactory: () => 'request-1',
    publishRequest() {},
  });
  t.after(() => {
    meetings.detach();
    store.close();
  });
  cleanupDirs.push(dir);

  meetings.requestMeeting({ topic: 'Persist me', requester: 'alpha', members: ['alpha'], reason: '' });
  meetings.detach();
  store.close();
  store = open(dbPath);
  meetings = new MeetingService({
    store, identity, manager, dispatcher: { deliverTo() {} }, meetingsDir: path.join(dir, 'archives'),
    now: () => new Date('2026-09-25T01:01:00.000Z'), idFactory: () => 'request-2',
    publishRequest() {},
  });
  assert.equal(meetings.listPendingMeetingRequests()[0].id, 'request-1');
});

test('meeting rename publishes, survives reopening, and refuses archived rooms', (t) => {
  const { meetings, dir, requestEvents, identity, manager } = fixture(t, async () => ({ text: SKIP_REPLY }));
  const room = meetings.create({ topic: 'Old topic', initiator: 'human', members: ['alpha'] });
  meetings.pause(room.id);
  requestEvents.length = 0;

  const renamed = meetings.rename(room.id, '  New topic  ');
  assert.equal(renamed.topic, 'New topic');
  assert.deepEqual(requestEvents, [{ type: 'meeting_update', id: room.id }]);
  assert.throws(() => meetings.rename('missing', 'No room'), error => error.code === 'meeting_not_found');
  assert.throws(() => meetings.rename(room.id, '   '), /topic must be a non-empty string/);

  const reopenedStore = open(path.join(dir, 'test.db'));
  const reopened = new MeetingService({
    store: reopenedStore, identity, manager, dispatcher: { deliverTo() {} },
    meetingsDir: path.join(dir, 'archives'), now: () => new Date('2026-09-25T02:00:00.000Z'),
    idFactory: () => 'unused', publishRequest() {},
  });
  t.after(() => { reopened.detach(); reopenedStore.close(); });
  assert.equal(reopened.list().find(item => item.id === room.id).topic, 'New topic');

  meetings.end(room.id, 'human', 'Finished.');
  assert.throws(() => meetings.rename(room.id, 'Too late'), error => error.code === 'meeting_archived');
});

test('resolved meeting requests survive reopening with their decisions', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-meeting-request-reopen-'));
  const dbPath = path.join(dir, 'test.db');
  const agents = [{ id: 'alpha', displayName: 'Alpha', transport: 'local', model: 'a' }];
  const identity = buildIdentity(agents);
  const manager = { get: id => agents.find(agent => agent.id === id) || null };
  let id = 0;
  let tick = 0;
  let store = open(dbPath);
  let meetings = new MeetingService({
    store, identity, manager, dispatcher: { async deliverTo() { return { text: SKIP_REPLY }; } },
    meetingsDir: path.join(dir, 'archives'),
    now: () => new Date(Date.UTC(2026, 8, 25, 1, 0, tick++)), idFactory: () => `request-${++id}`,
    publishRequest() {},
  });
  t.after(() => {
    meetings.detach();
    store.close();
  });
  cleanupDirs.push(dir);

  const approved = meetings.requestMeeting({
    topic: 'Persist approval', requester: 'alpha', members: ['alpha'], reason: '',
  });
  const approval = meetings.approveMeetingRequest(approved.id, {});
  await waitFor(() => meetings.get(approval.room.id).status === 'paused');
  const rejected = meetings.requestMeeting({
    topic: 'Persist rejection', requester: 'alpha', members: ['alpha'], reason: '',
  });
  meetings.rejectMeetingRequest(rejected.id, 'Try tomorrow.');
  meetings.detach();
  store.close();
  store = open(dbPath);
  meetings = new MeetingService({
    store, identity, manager, dispatcher: { deliverTo() {} }, meetingsDir: path.join(dir, 'archives'),
    now: () => new Date('2026-09-25T01:01:00.000Z'), idFactory: () => 'request-2',
    publishRequest() {},
  });
  assert.deepEqual(meetings.listResolvedMeetingRequests().map(request => request.id), [rejected.id, approved.id]);
  assert.deepEqual(meetings.getMeetingRequest(approved.id), {
    ...approval.request,
    resolvedAt: '2026-09-25T01:00:02.000Z',
    meetingId: approval.room.id,
  });
  assert.equal(meetings.getMeetingRequest(rejected.id).decisionReason, 'Try tomorrow.');
  assert.equal(meetings.getMeetingRequest(rejected.id).resolvedAt, '2026-09-25T01:00:04.000Z');
});

test('meeting turns await each busy member in join order, then all skips pause until a human resumes', async (t) => {
  const calls = [];
  const pending = [];
  const { meetings } = fixture(t, (id, prompt, options) => new Promise((resolve) => {
    calls.push({ id, prompt, options });
    pending.push(resolve);
  }));
  const room = meetings.create({ topic: 'release', initiator: 'human', members: ['alpha', 'beta'] });

  meetings.postHuman(room.id, 'What is left?');
  await waitFor(() => calls.length === 1);
  assert.equal(calls[0].id, 'alpha');
  assert.match(calls[0].prompt, /Topic: release/);
  assert.match(calls[0].prompt, new RegExp(SKIP_REPLY));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1, 'the second member waits for the busy first member');

  pending.shift()({ text: SKIP_REPLY });
  await waitFor(() => calls.length === 2);
  assert.equal(calls[1].id, 'beta');
  pending.shift()({ text: SKIP_REPLY });
  await waitFor(() => meetings.get(room.id).status === 'paused');
  assert.equal(calls.length, 2);

  meetings.postHuman(room.id, 'One more pass');
  await waitFor(() => calls.length === 3);
  assert.equal(meetings.get(room.id).status, 'open');
  pending.shift()({ text: SKIP_REPLY });
  await waitFor(() => calls.length === 4);
  pending.shift()({ text: SKIP_REPLY });
  await waitFor(() => meetings.get(room.id).status === 'paused');
  assert.deepEqual(calls.map(call => call.id), ['alpha', 'beta', 'alpha', 'beta']);
});

test('an in-flight reply survives a human interjection and its unseen skip does not pause the new round', async (t) => {
  const calls = [];
  const pending = [];
  const { meetings } = fixture(t, (id, prompt) => new Promise((resolve) => {
    calls.push({ id, prompt });
    pending.push(resolve);
  }));
  const room = meetings.create({ topic: 'interjection', initiator: 'human', members: ['alpha', 'beta'] });
  meetings.postHuman(room.id, 'old question');
  await waitFor(() => calls.length === 1);
  pending.shift()({ text: SKIP_REPLY });
  await waitFor(() => calls.length === 2);
  meetings.postHuman(room.id, 'NEW QUESTION FOR EVERYONE');
  pending.shift()({ text: SKIP_REPLY });
  await waitFor(() => calls.length === 3);
  assert.equal(calls[2].id, 'alpha');
  assert.deepEqual(meetings.get(room.id).roundSeen, ['beta']);
  assert.deepEqual(meetings.get(room.id).roundSkips, []);
  assert.equal(meetings.history(room.id).filter(row => row.content === SKIP_REPLY).length, 2,
    'the reply dispatched before the interjection still enters the room');
  pending.shift()({ text: SKIP_REPLY });
  await waitFor(() => calls.length === 4);
  assert.equal(calls[3].id, 'beta');
  assert.match(calls[3].prompt, /NEW QUESTION FOR EVERYONE/);
  assert.equal(meetings.get(room.id).status, 'open');
  pending.shift()({ text: SKIP_REPLY });
  await waitFor(() => calls.length === 5);
  assert.equal(calls[4].id, 'alpha');
  pending.shift()({ text: SKIP_REPLY });
  await waitFor(() => meetings.get(room.id).status === 'paused');
  assert.deepEqual(calls.map(call => call.id), ['alpha', 'beta', 'alpha', 'beta', 'alpha']);
});

test('a non-current member interjection does not discard or stop the active turn', async (t) => {
  const calls = [];
  const pending = [];
  const { meetings } = fixture(t, (id, prompt) => new Promise((resolve) => {
    calls.push({ id, prompt });
    pending.push(resolve);
  }));
  const room = meetings.create({ topic: 'member aside', initiator: 'human', members: ['alpha', 'beta'] });
  meetings.postHuman(room.id, 'Start the round');
  await waitFor(() => calls.length === 1);

  meetings.postMember(room.id, 'beta', 'Beta adds an aside');
  pending.shift()({ text: 'Alpha finishes the active turn' });
  await waitFor(() => calls.length === 2);

  assert.equal(calls[1].id, 'beta');
  assert.deepEqual(
    meetings.history(room.id).map(row => row.content),
    ['Start the round', 'Beta adds an aside', 'Alpha finishes the active turn'],
  );
  assert.equal(meetings.get(room.id).nextMember, 1);

  meetings.end(room.id, 'human', 'Enough evidence.');
  meetings.postHuman(room.id, 'Resume after the archive marker');
  pending.shift()({ text: 'late beta reply' });
  await waitFor(() => calls.length === 3);
  assert.equal(calls[2].id, 'beta');
  assert.doesNotMatch(meetings.history(room.id).map(row => row.content).join('\n'), /late beta reply/);

  meetings.end(room.id, 'human', 'Resumed turn also ended.');
  pending.shift()({ text: 'second late beta reply' });
  await waitFor(() => meetings.running.size === 0);
  assert.equal(meetings.history(room.id).at(-1).content, END_MARKER);
  assert.doesNotMatch(meetings.history(room.id).map(row => row.content).join('\n'), /late beta reply/);
});

test('a human mention speaks immediately without occupying the ordered turn', async (t) => {
  const calls = [];
  const { meetings } = fixture(t, (id, prompt, options) => new Promise((resolve) => {
    calls.push({ id, prompt, options, resolve });
  }));
  const room = meetings.create({ topic: 'mention order', initiator: 'human', members: ['alpha', 'beta'] });
  meetings.postHuman(room.id, '@Beta please lead with one thought');
  await waitFor(() => calls.length === 1);

  assert.deepEqual(calls.map(call => call.id), ['beta']);
  assert.equal(calls[0].options.source, `meeting:${room.id}:mention`);
  calls[0].resolve({ text: 'Beta extra answer' });
  await waitFor(() => calls.length === 2);
  assert.equal(meetings.get(room.id).nextMember, 0);
  assert.deepEqual(meetings.get(room.id).roundSeen, []);

  calls[1].resolve({ text: 'Alpha regular answer' });
  await waitFor(() => calls.length === 3);
  assert.equal(calls[2].id, 'beta');
  assert.match(calls[2].prompt, /Alpha regular answer/);
  assert.doesNotMatch(calls[2].prompt, /@Beta please lead/);

  meetings.end(room.id, 'human', 'Mention order verified.');
  calls[2].resolve({ text: 'late beta regular answer' });
  await waitFor(() => meetings.running.size === 0);
});

test('a mention reply posted through say stays extra and is not posted again from the runner result', async (t) => {
  const calls = [];
  const { meetings } = fixture(t, (id, prompt, options) => new Promise((resolve) => {
    calls.push({ id, prompt, options, resolve });
  }));
  const room = meetings.create({ topic: 'mention via say', initiator: 'human', members: ['alpha', 'beta'] });
  meetings.postHuman(room.id, '@Alpha answer outside the normal round');
  await waitFor(() => calls.length === 1);

  meetings.postMember(room.id, 'alpha', SKIP_REPLY);
  assert.equal(meetings.get(room.id).nextMember, 0);
  assert.deepEqual(meetings.get(room.id).roundSeen, []);
  assert.deepEqual(meetings.get(room.id).roundSkips, []);

  calls[0].resolve({ text: 'Tool post complete' });
  await waitFor(() => calls.length === 2);
  assert.equal(calls[1].id, 'alpha');
  assert.equal(calls[1].options.source, `meeting:${room.id}`);
  assert.doesNotMatch(meetings.history(room.id).map(row => row.content).join('\n'), /Tool post complete/);

  meetings.end(room.id, 'human', 'Tool reply ownership verified.');
  calls[1].resolve({ text: 'late ordered reply' });
  await waitFor(() => meetings.running.size === 0 && meetings.mentions.size === 0);
});

test('an ordered skip posted through say does not count for a human message the turn did not see', async (t) => {
  const calls = [];
  const { meetings } = fixture(t, (id, prompt, options) => new Promise((resolve) => {
    calls.push({ id, prompt, options, resolve });
  }));
  const room = meetings.create({ topic: 'unseen say reply', initiator: 'human', members: ['alpha', 'beta'] });
  meetings.postHuman(room.id, 'OLD QUESTION');
  await waitFor(() => calls.length === 1);
  meetings.postHuman(room.id, 'NEW QUESTION');

  meetings.postMember(room.id, 'alpha', SKIP_REPLY);
  assert.deepEqual(meetings.get(room.id).roundSeen, ['alpha']);
  assert.deepEqual(meetings.get(room.id).roundSkips, []);
  calls[0].resolve({ text: 'Tool post complete' });

  await waitFor(() => calls.length === 2);
  assert.equal(calls[1].id, 'beta');
  calls[1].resolve({ text: SKIP_REPLY });
  await waitFor(() => calls.length === 3);
  assert.equal(calls[2].id, 'alpha');
  assert.match(calls[2].prompt, /NEW QUESTION/);
  assert.equal(meetings.get(room.id).status, 'open');
  assert.doesNotMatch(meetings.history(room.id).map(row => row.content).join('\n'), /Tool post complete/);

  meetings.end(room.id, 'human', 'Unseen tool reply verified.');
  calls[2].resolve({ text: 'late ordered reply' });
  await waitFor(() => meetings.running.size === 0);
});

test('queued mentions keep the end generation from when they were requested', async (t) => {
  const calls = [];
  const { meetings } = fixture(t, (id, prompt, options) => new Promise((resolve) => {
    calls.push({ id, prompt, options, resolve });
  }));
  const room = meetings.create({ topic: 'queued mention generation', initiator: 'human', members: ['alpha', 'beta'] });
  meetings.postHuman(room.id, '@Alpha FIRST');
  meetings.postHuman(room.id, '@Alpha SECOND');
  await waitFor(() => calls.length === 1);

  meetings.end(room.id, 'human', 'End the old generation.');
  assert.equal(meetings.get(room.id).status, 'ended');
  assert.equal(calls.length, 1, 'the queued second mention is not dispatched while ended');
  meetings.postHuman(room.id, 'Resume without a mention');
  calls[0].resolve({ text: 'OLD FIRST MENTION REPLY' });

  await waitFor(() => calls.length === 2);
  assert.equal(calls[1].options.source, `meeting:${room.id}`);
  assert.doesNotMatch(
    meetings.history(room.id).map(row => row.content).join('\n'),
    /OLD FIRST MENTION REPLY|OLD SECOND MENTION REPLY/,
  );

  meetings.end(room.id, 'human', 'Queued mention generation verified.');
  calls[1].resolve({ text: 'late resumed reply' });
  await waitFor(() => meetings.running.size === 0 && meetings.mentions.size === 0);
});

test('mentioning the next member gives it one extra reply before its regular turn', async (t) => {
  const calls = [];
  const { meetings } = fixture(t, (id, prompt, options) => new Promise((resolve) => {
    calls.push({ id, prompt, options, resolve });
  }));
  const room = meetings.create({ topic: 'same member twice', initiator: 'human', members: ['alpha'] });
  meetings.postHuman(room.id, '@Alpha answer now and keep your turn');
  await waitFor(() => calls.length === 1);
  assert.equal(calls[0].options.source, `meeting:${room.id}:mention`);

  calls[0].resolve({ text: 'Alpha extra answer' });
  await waitFor(() => calls.length === 2);
  assert.equal(calls[1].options.source, `meeting:${room.id}`);
  assert.match(calls[1].prompt, /No new messages since your previous turn/);
  assert.equal(meetings.get(room.id).nextMember, 0);
  assert.deepEqual(meetings.get(room.id).roundSeen, []);

  meetings.end(room.id, 'human', 'Two deliveries verified.');
  calls[1].resolve({ text: 'late regular answer' });
  await waitFor(() => meetings.running.size === 0);
});

test('human mentions fan out only to room members and member mentions stay plain text', async (t) => {
  const calls = [];
  const { meetings } = fixture(t, (id, prompt, options) => new Promise((resolve) => {
    calls.push({ id, prompt, options, resolve });
  }));
  const room = meetings.create({ topic: 'mention scope', initiator: 'human', members: ['alpha', 'beta'] });
  meetings.postHuman(room.id, '@Alpha and @Beta respond; @Terminal is not in this room');
  await waitFor(() => calls.length === 2);
  assert.deepEqual(new Set(calls.map(call => call.id)), new Set(['alpha', 'beta']));
  assert.ok(calls.every(call => call.options.source.endsWith(':mention')));

  meetings.postMember(room.id, 'beta', '@Alpha this is ordinary member text');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2, 'a member-authored @ does not create another delivery');

  for (const call of calls.slice(0, 2)) call.resolve({ text: `${call.id} extra answer` });
  await waitFor(() => calls.length === 3);
  assert.equal(calls[2].id, 'alpha');
  assert.equal(calls[2].options.source, `meeting:${room.id}`);

  meetings.end(room.id, 'human', 'Mention scope verified.');
  calls[2].resolve({ text: 'late alpha regular answer' });
  await waitFor(() => meetings.running.size === 0);
});

test('human close waits for in-flight speech, ignores the scribe cursor, and ends through the archive path', async (t) => {
  const calls = [];
  const { meetings, requestEvents } = fixture(t, (id, prompt, options) => new Promise((resolve, reject) => {
    calls.push({ id, prompt, options, resolve, reject });
  }));
  const room = meetings.create({ topic: 'minutes flow', initiator: 'human', members: ['alpha', 'beta'] });
  assert.deepEqual(requestEvents, [{ type: 'meeting_update', id: room.id }],
    'create publishes the list invalidation event');
  requestEvents.length = 0;

  meetings.postHuman(room.id, 'CURSOR_OLD_UNIQUE');
  await waitFor(() => calls.length === 1);
  calls[0].resolve({ text: SKIP_REPLY });
  await waitFor(() => calls.length === 2);
  calls[1].resolve({ text: SKIP_REPLY });
  await waitFor(() => meetings.get(room.id).status === 'paused');

  meetings.postHuman(room.id, 'IN_FLIGHT_QUESTION_UNIQUE');
  await waitFor(() => calls.length === 3);
  requestEvents.length = 0;
  const closing = meetings.close(room.id, 'beta');
  assert.equal(closing.status, 'paused');
  assert.equal(closing.closing.scribe, 'beta');
  assert.match(closing.closing.since, /^2026-09-25T01:00:/);
  assert.equal(calls.length, 3, 'minutes wait for the already-started turn');
  assert.equal(meetings.currentDelivery(room.id, 'alpha').kind, 'turn',
    'the ordinary turn already owns the window before the meeting is paused');
  assert.deepEqual(requestEvents, [{ type: 'meeting_update', id: room.id }]);
  assert.equal(meetings.history(room.id).at(-1).content, '请 Beta 写纪要并结束会议');

  calls[2].resolve({ text: 'IN_FLIGHT_REPLY_UNIQUE' });
  await waitFor(() => calls.length === 4);
  assert.equal(calls[3].id, 'beta');
  assert.equal(calls[3].options.source, `meeting:${room.id}:minutes`);
  assert.equal(calls[3].options.caller, 'meeting');
  assert.match(calls[3].prompt, /^\[meeting room-1\] Topic: minutes flow/m);
  assert.match(calls[3].prompt, /CURSOR_OLD_UNIQUE/);
  assert.match(calls[3].prompt, /IN_FLIGHT_REPLY_UNIQUE/);
  assert.match(calls[3].prompt, /entire reply will be used as the minutes/);

  const endUpdates = [];
  meetings.publishRequest = event => endUpdates.push({ event, meeting: meetings.list()[0] });
  calls[3].resolve({ text: 'MINUTES_CONCLUSION_UNIQUE' });
  await waitFor(() => meetings.get(room.id).status === 'ended');
  const listed = meetings.list()[0];
  assert.equal(listed.nextSpeaker, 'beta');
  assert.equal(listed.conclusion, 'MINUTES_CONCLUSION_UNIQUE');
  assert.equal(listed.closing, null);
  const archived = fs.readFileSync(listed.archiveFile, 'utf8');
  assert.match(archived, /## Conclusion\n\nMINUTES_CONCLUSION_UNIQUE/);
  assert.equal((archived.match(new RegExp(END_MARKER, 'g')) || []).length, 1);
  assert.deepEqual(endUpdates.at(-1), {
    event: { type: 'meeting_update', id: room.id },
    meeting: listed,
  }, 'the end event observes ended state after closing is cleared');
});

test('pause and close enforce the meeting state table without restarting closing', async (t) => {
  const calls = [];
  const { meetings, requestEvents } = fixture(t, (id, prompt, options) => new Promise(resolve => {
    calls.push({ id, prompt, options, resolve });
  }));
  const room = meetings.create({ topic: 'state table', initiator: 'human', members: ['alpha'] });
  requestEvents.length = 0;
  meetings.addMember(room.id, 'beta');
  assert.deepEqual(requestEvents, [{ type: 'meeting_update', id: room.id }],
    'a direct save publishes list invalidation');
  requestEvents.length = 0;

  assert.throws(() => meetings.close(room.id, 'terminal'), error => error.code === 'meeting_scribe_not_member');
  assert.equal(meetings.get(room.id).status, 'open');
  const paused = meetings.pause(room.id);
  assert.equal(paused.status, 'paused');
  assert.equal(meetings.history(room.id).at(-1).content, '已叫停，说一句就接着');
  assert.deepEqual(requestEvents, [{ type: 'meeting_update', id: room.id }],
    'postAndSave publishes list invalidation after the message and state are saved');
  const historyLength = meetings.history(room.id).length;
  assert.equal(meetings.pause(room.id).status, 'paused');
  assert.equal(meetings.history(room.id).length, historyLength, 'pausing twice adds no second system row');

  const first = meetings.close(room.id, 'alpha');
  assert.equal(meetings.history(room.id).length, historyLength + 1);
  assert.equal(meetings.history(room.id).at(-1).content, '请 Alpha 写纪要并结束会议');
  await waitFor(() => calls.length === 1);
  assert.throws(() => meetings.close(room.id, 'terminal'), error => error.code === 'meeting_closing',
    'an active closing is rejected before validating a replacement scribe');
  assert.throws(() => meetings.close(room.id, 'beta'), error => error.code === 'meeting_closing');
  assert.equal(meetings.pause(room.id).closing.since, first.closing.since);
  const ended = meetings.end(room.id, 'human', 'Initiator ended while minutes were pending.');
  assert.equal(ended.room.closing, null);
  calls[0].resolve({ text: 'LATE_MINUTES_MUST_BE_DROPPED' });
  await waitFor(() => meetings.deliveries.size === 0);
  assert.doesNotMatch(meetings.history(room.id).map(row => row.content).join('\n'), /LATE_MINUTES/);
  assert.throws(() => meetings.pause(room.id), error => error.code === 'meeting_already_ended');
  assert.throws(() => meetings.close(room.id, 'alpha'), error => error.code === 'meeting_already_ended');
});

test('closing while another member is speaking keeps the original scribe and timer', async (t) => {
  const calls = [];
  const { meetings } = fixture(t, (id, prompt, options) => new Promise(resolve => {
    calls.push({ id, prompt, options, resolve });
  }));
  const room = meetings.create({ topic: 'waiting state', initiator: 'human', members: ['alpha', 'beta'] });

  meetings.postHuman(room.id, 'ALPHA_IN_FLIGHT');
  await waitFor(() => calls.length === 1);
  const closing = meetings.close(room.id, 'beta').closing;
  const historyLength = meetings.history(room.id).length;
  assert.throws(() => meetings.close(room.id, 'alpha'), error => error.code === 'meeting_closing');
  assert.throws(() => meetings.close(room.id, 'terminal'), error => error.code === 'meeting_closing');
  assert.deepEqual(meetings.pause(room.id).closing, closing);
  assert.equal(meetings.history(room.id).length, historyLength);

  calls[0].resolve({ text: 'ALPHA_FINISHED_BEFORE_MINUTES' });
  await waitFor(() => calls.length === 2);
  assert.equal(calls[1].id, 'beta');
  assert.match(calls[1].prompt, /ALPHA_FINISHED_BEFORE_MINUTES/);
  calls[1].resolve({ text: SKIP_REPLY });
  await waitFor(() => meetings.list()[0].closing === null);
});

test('non-member close keeps paused and ended error precedence', (t) => {
  const { meetings } = fixture(t, async () => ({ text: SKIP_REPLY }));
  const paused = meetings.create({ topic: 'paused non-member', initiator: 'human', members: ['alpha'] });
  meetings.pause(paused.id);
  assert.throws(() => meetings.close(paused.id, 'terminal'), error => error.code === 'meeting_scribe_not_member');
  assert.equal(meetings.get(paused.id).status, 'paused');

  const ended = meetings.create({ topic: 'ended non-member', initiator: 'human', members: ['alpha'] });
  meetings.end(ended.id, 'human', 'Finished already.');
  assert.throws(() => meetings.close(ended.id, 'terminal'), error => error.code === 'meeting_already_ended');
});

test('waiting closing handles initiator end, removal, archive, and detach through public owners', async (t) => {
  await t.test('initiator end', async (subtest) => {
    const calls = [];
    const { meetings } = fixture(subtest, (id, prompt, options) => new Promise(resolve => {
      calls.push({ id, prompt, options, resolve });
    }));
    const room = meetings.create({ topic: 'waiting end', initiator: 'human', members: ['alpha', 'beta'] });
    meetings.postHuman(room.id, 'ALPHA_BUSY_BEFORE_END');
    await waitFor(() => calls.length === 1);
    meetings.close(room.id, 'beta');
    const ended = meetings.end(room.id, 'human', 'Ended while waiting.');
    assert.equal(ended.room.status, 'ended');
    assert.equal(ended.room.closing, null);
    assert.equal(meetings.history(room.id).at(-1).content, END_MARKER);
    calls[0].resolve({ text: 'ALPHA_FINISHED_AFTER_END' });
    await waitFor(() => meetings.running.size === 0);
    assert.equal(calls.length, 1, 'the waiting minutes request never dispatches after end');
  });

  for (const action of ['remove', 'archive']) {
    await t.test(action, async (subtest) => {
      const calls = [];
      const { meetings } = fixture(subtest, (id, prompt, options) => new Promise(resolve => {
        calls.push({ id, prompt, options, resolve });
      }));
      const room = meetings.create({ topic: `waiting ${action}`, initiator: 'human', members: ['alpha', 'beta'] });
      meetings.postHuman(room.id, 'ALPHA_BUSY_BEFORE_REMOVAL');
      await waitFor(() => calls.length === 1);
      meetings.close(room.id, 'beta');
      if (action === 'remove') meetings.removeMember(room.id, 'beta');
      else assert.equal(meetings.removeMemberFromAll('beta'), 1);
      assert.equal(meetings.list()[0].closing, null);
      assert.match(meetings.history(room.id).at(-1).content,
        action === 'remove' ? /被移出会议/ : /窗口已归档/);
      calls[0].resolve({ text: 'ALPHA_FINISHED_AFTER_REMOVAL' });
      await waitFor(() => meetings.running.size === 0);
      assert.equal(calls.length, 1, 'removal prevents the waiting minutes dispatch');
    });
  }

  await t.test('detach', async (subtest) => {
    const clock = fakeClosingClock();
    const calls = [];
    const { meetings } = fixture(subtest, (id, prompt, options) => new Promise(resolve => {
      calls.push({ id, prompt, options, resolve });
    }), { closingClock: clock });
    const room = meetings.create({ topic: 'waiting detach', initiator: 'human', members: ['alpha', 'beta'] });
    meetings.postHuman(room.id, 'ALPHA_BUSY_BEFORE_DETACH');
    await waitFor(() => calls.length === 1);
    meetings.close(room.id, 'beta');
    assert.equal(clock.pending(), 1);
    meetings.detach();
    assert.equal(clock.pending(), 0);
    assert.equal(meetings.get(room.id).status, 'paused');
  });
});

test('minutes from an ended cycle stay discarded after reopen and a second close', async (t) => {
  const calls = [];
  const logs = [];
  const { meetings } = fixture(t, (id, prompt, options) => new Promise(resolve => {
    calls.push({ id, prompt, options, resolve });
  }), { logbook: { append: entry => logs.push(entry) } });
  const room = meetings.create({ topic: 'ended cycle', initiator: 'human', members: ['alpha', 'beta'] });

  meetings.close(room.id, 'alpha');
  await waitFor(() => calls.length === 1);
  meetings.end(room.id, 'human', 'AUTHORITATIVE_END');
  meetings.postHuman(room.id, 'NEW_DISCUSSION');
  await waitFor(() => calls.length === 2);
  meetings.close(room.id, 'beta');
  calls[0].resolve({ text: 'OLD_ENDED_CYCLE_MINUTES' });
  await waitFor(() => logs.some(entry => /discarded ended-cycle minutes reply length=23/.test(entry.text)));
  calls[1].resolve({ text: 'NEW_IN_FLIGHT_REPLY' });
  await waitFor(() => calls.length === 3);
  assert.doesNotMatch(calls[2].prompt, /OLD_ENDED_CYCLE_MINUTES/);
  calls[2].resolve({ text: SKIP_REPLY });
  await waitFor(() => meetings.list()[0].closing === null);

  assert.equal(meetings.get(room.id).status, 'paused');
  assert.doesNotMatch(
    meetings.history(room.id).map(row => row.content).join('\n'),
    /OLD_ENDED_CYCLE_MINUTES/,
  );
});

test('partial minutes stay as ordinary speech and leave a retryable failure', async (t) => {
  const clock = fakeClosingClock();
  const calls = [];
  const { meetings } = fixture(t, (id, prompt, options) => new Promise(resolve => {
    calls.push({ id, prompt, options, resolve });
  }), { closingClock: clock });
  const room = meetings.create({ topic: 'partial minutes', initiator: 'human', members: ['alpha', 'beta'] });
  const roomEvents = [];
  meetings.hub(room.id).addClient({
    write: frame => roomEvents.push(JSON.parse(frame.slice(6))),
  });

  meetings.close(room.id, 'alpha');
  await waitFor(() => calls.length === 1);
  assert.equal(clock.pending(), 1);
  calls[0].resolve({ text: 'HALF_MINUTES_UNIQUE', partial: true });
  await waitFor(() => meetings.list()[0].closing === null);
  assert.equal(clock.pending(), 0);
  const listed = meetings.list()[0];
  const history = meetings.history(room.id);
  assert.equal(listed.status, 'paused');
  assert.equal(listed.archiveFile, null);
  assert.equal(listed.conclusion, null);
  assert.equal(history.at(-2).content, 'HALF_MINUTES_UNIQUE');
  assert.equal(history.at(-1).content, 'Alpha 没写成纪要（没写完），会议没结束');
  assert.equal(roomEvents.at(-1).error, true);

  const retry = meetings.close(room.id, 'beta');
  assert.equal(retry.closing.scribe, 'beta');
  await waitFor(() => calls.length === 2);
  calls[1].resolve({ text: SKIP_REPLY });
  await waitFor(() => meetings.list()[0].closing === null);
});

test('interrupted minutes follow the same incomplete path as partial output', async (t) => {
  const calls = [];
  const { meetings } = fixture(t, (id, prompt, options) => new Promise(resolve => {
    calls.push({ id, prompt, options, resolve });
  }));
  const room = meetings.create({ topic: 'interrupted minutes', initiator: 'human', members: ['alpha'] });

  meetings.close(room.id, 'alpha');
  await waitFor(() => calls.length === 1);
  calls[0].resolve({ text: 'INTERRUPTED_HALF_UNIQUE', interrupted: true });
  await waitFor(() => meetings.list()[0].closing === null);
  const listed = meetings.list()[0];
  assert.equal(listed.status, 'paused');
  assert.equal(listed.archiveFile, null);
  assert.equal(listed.conclusion, null);
  assert.deepEqual(meetings.history(room.id).slice(-2).map(row => row.content), [
    'INTERRUPTED_HALF_UNIQUE',
    'Alpha 没写成纪要（没写完），会议没结束',
  ]);
});

test('minutes freshness rechecks scribe membership when the queued request starts', async (t) => {
  let meetings;
  let store;
  let roomId;
  let checked = false;
  ({ meetings, store } = fixture(t, async (id, prompt, options) => {
    store.db.prepare('UPDATE meetings SET members = ? WHERE id = ?').run('[]', roomId);
    assert.deepEqual(options.freshness(), {
      skip: true, reason: 'meeting minutes request is no longer current',
    });
    checked = true;
    return { text: '', skipped: 'stale' };
  }));
  const room = meetings.create({ topic: 'member freshness', initiator: 'human', members: ['alpha'] });
  roomId = room.id;

  meetings.close(room.id, 'alpha');
  await waitFor(() => checked);
});

test('cancelled minutes returning no contribution are logged without becoming speech', async (t) => {
  const calls = [];
  const logs = [];
  const { meetings } = fixture(t, (id, prompt, options) => new Promise(resolve => {
    calls.push({ id, prompt, options, resolve });
  }), { logbook: { append: entry => logs.push(entry) } });
  const room = meetings.create({ topic: 'late skip', initiator: 'human', members: ['alpha'] });

  meetings.close(room.id, 'alpha');
  await waitFor(() => calls.length === 1);
  meetings.postHuman(room.id, 'CANCEL_MINUTES');
  await waitFor(() => calls.length === 2);
  calls[0].resolve({ text: SKIP_REPLY });
  await waitFor(() => meetings.deliveries.get(`${room.id}\0alpha`)?.length === 1);
  assert.doesNotMatch(meetings.history(room.id).map(row => row.content).join('\n'), /没有补充/);
  assert.ok(logs.some(entry => /ignored late minutes skip length=4/.test(entry.text)));

  meetings.end(room.id, 'human', 'Cancelled minutes stayed silent.');
  calls[1].resolve({ text: 'late ordinary reply' });
  await waitFor(() => meetings.running.size === 0);
});

test('cancelled empty minutes reply is logged without becoming speech', async (t) => {
  const calls = [];
  const logs = [];
  const { meetings } = fixture(t, (id, prompt, options) => new Promise(resolve => {
    calls.push({ id, prompt, options, resolve });
  }), { logbook: { append: entry => logs.push(entry) } });
  const room = meetings.create({ topic: 'late empty', initiator: 'human', members: ['alpha'] });

  meetings.close(room.id, 'alpha');
  await waitFor(() => calls.length === 1);
  meetings.postHuman(room.id, 'CANCEL_EMPTY_MINUTES');
  await waitFor(() => calls.length === 2);
  calls[0].resolve({ text: '' });
  await waitFor(() => logs.some(entry => /ignored late minutes empty length=0/.test(entry.text)));
  assert.equal(meetings.history(room.id).some(row => row.content === ''), false);

  meetings.pause(room.id);
  calls[1].resolve({ text: 'ordinary reply after cancellation' });
  await waitFor(() => meetings.running.size === 0);
});

test('late empty and thrown minutes only log in open and paused cells', async (t) => {
  for (const [kind, expectedStatus] of [['throw', 'open'], ['throw', 'paused'], ['empty', 'paused']]) {
    await t.test(`${kind} while ${expectedStatus}`, async (subtest) => {
      const calls = [];
      const logs = [];
      const { meetings } = fixture(subtest, (id, prompt, options) => new Promise((resolve, reject) => {
        calls.push({ id, prompt, options, resolve, reject });
      }), { logbook: { append: entry => logs.push(entry) } });
      const room = meetings.create({ topic: `late ${kind} ${expectedStatus}`, initiator: 'human', members: ['alpha'] });
      meetings.close(room.id, 'alpha');
      await waitFor(() => calls.length === 1);
      meetings.postHuman(room.id, 'CANCEL_BEFORE_LATE_RESULT');
      await waitFor(() => calls.length === 2);
      if (expectedStatus === 'paused') meetings.pause(room.id);
      const historyLength = meetings.history(room.id).length;

      if (kind === 'throw') calls[0].reject(new Error(`late throw while ${expectedStatus}`));
      else calls[0].resolve({ text: '' });
      await waitFor(() => logs.some(entry => (kind === 'throw'
        ? entry.text.includes(`minutes dispatch failed: late throw while ${expectedStatus}`)
        : /ignored late minutes empty length=0/.test(entry.text))));
      assert.equal(meetings.get(room.id).status, expectedStatus);
      assert.equal(meetings.history(room.id).length, historyLength);

      calls[1].resolve({ text: 'ordinary reply after cancellation' });
      await waitFor(() => meetings.running.size === 0);
    });
  }
});

test('minutes timeout while ordinary speech is in flight never dispatches the scribe request', async (t) => {
  const clock = fakeClosingClock();
  const calls = [];
  const { meetings } = fixture(t, (id, prompt, options) => new Promise(resolve => {
    calls.push({ id, prompt, options, resolve });
  }), { closingClock: clock });
  const room = meetings.create({ topic: 'waiting timeout', initiator: 'human', members: ['alpha'] });

  meetings.postHuman(room.id, 'IN_FLIGHT_BEFORE_MINUTES');
  await waitFor(() => calls.length === 1);
  meetings.close(room.id, 'alpha');
  clock.advance(10 * 60 * 1000);
  assert.equal(meetings.list()[0].closing, null);
  assert.match(meetings.history(room.id).at(-1).content, /超时/);

  calls[0].resolve({ text: 'IN_FLIGHT_FINISHED_AFTER_TIMEOUT' });
  await waitFor(() => meetings.running.size === 0);
  assert.equal(calls.length, 1, 'the expired minutes request never reaches the dispatcher');
  assert.ok(meetings.history(room.id).some(row => row.content === 'IN_FLIGHT_FINISHED_AFTER_TIMEOUT'));
});

test('human cancellation while ordinary speech is in flight never dispatches minutes', async (t) => {
  const calls = [];
  const { meetings } = fixture(t, (id, prompt, options) => new Promise(resolve => {
    calls.push({ id, prompt, options, resolve });
  }));
  const room = meetings.create({ topic: 'waiting cancel', initiator: 'human', members: ['alpha'] });

  meetings.postHuman(room.id, 'IN_FLIGHT_BEFORE_CANCEL');
  await waitFor(() => calls.length === 1);
  meetings.close(room.id, 'alpha');
  meetings.postHuman(room.id, 'CANCEL_WHILE_WAITING');
  meetings.pause(room.id);
  calls[0].resolve({ text: 'IN_FLIGHT_FINISHED_AFTER_CANCEL' });
  await waitFor(() => meetings.running.size === 0);
  assert.equal(calls.some(call => call.options.source.endsWith(':minutes')), false);
  assert.ok(meetings.history(room.id).some(row => row.content === 'IN_FLIGHT_FINISHED_AFTER_CANCEL'));
});

test('minutes timeout clears closing, permits retry, and late active output becomes ordinary speech', async (t) => {
  const clock = fakeClosingClock();
  const calls = [];
  const logs = [];
  const { meetings } = fixture(t, (id, prompt, options) => new Promise(resolve => {
    calls.push({ id, prompt, options, resolve });
  }), { closingClock: clock, logbook: { append: entry => logs.push(entry) } });
  const room = meetings.create({ topic: 'minutes timeout', initiator: 'human', members: ['alpha'] });

  meetings.close(room.id, 'alpha');
  await waitFor(() => calls.length === 1);
  assert.equal(clock.pending(), 1);
  clock.advance(10 * 60 * 1000);
  assert.equal(meetings.list()[0].closing, null);
  assert.match(meetings.history(room.id).at(-1).content, /超时/);
  calls[0].resolve({ text: 'LATE_AFTER_TIMEOUT_UNIQUE' });
  await waitFor(() => meetings.history(room.id).some(row => row.content === 'LATE_AFTER_TIMEOUT_UNIQUE'));
  assert.equal(meetings.get(room.id).status, 'paused');

  meetings.close(room.id, 'alpha');
  await waitFor(() => calls.length === 2);
  clock.advance(10 * 60 * 1000);
  calls[1].resolve({ text: SKIP_REPLY });
  await waitFor(() => meetings.deliveries.size === 0);
  assert.equal(meetings.history(room.id).some(row => row.content === SKIP_REPLY), false,
    'a late skip after timeout is not posted as ordinary speech');
  assert.ok(logs.some(entry => /ignored late minutes skip length=4/.test(entry.text)));

  meetings.close(room.id, 'alpha');
  await waitFor(() => calls.length === 3);
  calls[2].resolve({ text: SKIP_REPLY });
  await waitFor(() => meetings.list()[0].closing === null);
  assert.equal(meetings.get(room.id).status, 'paused');
  assert.match(meetings.history(room.id).at(-1).content, /没有写出纪要/);

  meetings.close(room.id, 'alpha');
  await waitFor(() => calls.length === 4);
  calls[3].resolve({ text: '' });
  await waitFor(() => meetings.list()[0].closing === null);
  assert.match(meetings.history(room.id).at(-1).content, /回话为空/);

  meetings.close(room.id, 'alpha');
  await waitFor(() => calls.length === 5);
  assert.equal(clock.pending(), 1);
  meetings.detach();
  assert.equal(clock.pending(), 0, 'backend detach clears the in-memory minutes timer');
  assert.equal(meetings.get(room.id).status, 'paused');
});

test('human speech cancels minutes while a dispatch failure and scribe removal leave a retryable pause', async (t) => {
  const calls = [];
  const { meetings } = fixture(t, (id, prompt, options) => new Promise((resolve, reject) => {
    calls.push({ id, prompt, options, resolve, reject });
  }));
  const room = meetings.create({ topic: 'cancel minutes', initiator: 'human', members: ['alpha', 'beta'] });

  meetings.close(room.id, 'alpha');
  await waitFor(() => calls.length === 1);
  const cancelUpdates = [];
  meetings.publishRequest = event => cancelUpdates.push({ event, closing: meetings.list()[0].closing });
  meetings.postHuman(room.id, 'HUMAN_CANCELS_MINUTES');
  assert.equal(meetings.list()[0].closing, null);
  assert.equal(meetings.get(room.id).status, 'open');
  assert.deepEqual(cancelUpdates.at(-1), {
    event: { type: 'meeting_update', id: room.id }, closing: null,
  }, 'human speech clears closing before publishing the list invalidation');
  calls[0].resolve({ text: 'LATE_AFTER_HUMAN_UNIQUE' });
  await waitFor(() => meetings.history(room.id).some(row => row.content === 'LATE_AFTER_HUMAN_UNIQUE'));

  meetings.pause(room.id);
  await waitFor(() => calls.length >= 2);
  calls[1].resolve({ text: 'ordinary in-flight turn' });
  await waitFor(() => meetings.running.size === 0);
  assert.ok(meetings.history(room.id).some(row => row.content === 'ordinary in-flight turn'));
  meetings.close(room.id, 'beta');
  await waitFor(() => calls.length === 3);
  calls[2].reject(new Error('fixture dispatch broke'));
  await waitFor(() => meetings.list()[0].closing === null);
  assert.match(meetings.history(room.id).at(-1).content, /递送失败/);

  meetings.close(room.id, 'alpha');
  await waitFor(() => calls.length === 4);
  meetings.removeMember(room.id, 'alpha');
  assert.equal(meetings.list()[0].closing, null);
  assert.match(meetings.history(room.id).at(-1).content, /被移出会议/);

  meetings.close(room.id, 'beta');
  await waitFor(() => calls.length === 5);
  assert.equal(meetings.removeMemberFromAll('beta'), 1);
  assert.equal(meetings.list()[0].closing, null);
  assert.strictEqual(meetings.list()[0].nextSpeaker, null);
  assert.match(meetings.history(room.id).at(-1).content, /窗口已归档/);
});

test('a stale dispatch failure cannot clear a newer closing or add another failure row', async (t) => {
  const calls = [];
  const logs = [];
  const { meetings } = fixture(t, (id, prompt, options) => new Promise((resolve, reject) => {
    calls.push({ id, prompt, options, resolve, reject });
  }), { logbook: { append: entry => logs.push(entry) } });
  const room = meetings.create({ topic: 'stale dispatch failure', initiator: 'human', members: ['alpha', 'beta'] });

  meetings.close(room.id, 'alpha');
  await waitFor(() => calls.length === 1);
  meetings.postHuman(room.id, 'CANCEL_ALPHA_MINUTES');
  await waitFor(() => calls.length === 2);
  const betaClosing = meetings.close(room.id, 'beta').closing;
  calls[0].reject(new Error('late alpha dispatch error'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(meetings.list()[0].closing, betaClosing);
  assert.equal(meetings.history(room.id).some(row => /递送失败/.test(row.content)), false);
  assert.ok(logs.some(entry => /minutes dispatch failed: late alpha dispatch error/.test(entry.text)));

  calls[1].resolve({ text: 'ORDINARY_BEFORE_BETA_MINUTES' });
  await waitFor(() => calls.length === 3);
  assert.equal(calls[2].id, 'beta');
  calls[2].resolve({ text: SKIP_REPLY });
  await waitFor(() => meetings.list()[0].closing === null);
});

test('ended meetings only log late empty, skip, and thrown minutes results', async (t) => {
  for (const kind of ['empty', 'skip', 'throw']) {
    await t.test(kind, async (subtest) => {
      const calls = [];
      const logs = [];
      const { meetings } = fixture(subtest, (id, prompt, options) => new Promise((resolve, reject) => {
        calls.push({ id, prompt, options, resolve, reject });
      }), { logbook: { append: entry => logs.push(entry) } });
      const room = meetings.create({ topic: `ended late ${kind}`, initiator: 'human', members: ['alpha'] });
      meetings.close(room.id, 'alpha');
      await waitFor(() => calls.length === 1);
      meetings.end(room.id, 'human', `AUTHORITATIVE_${kind.toUpperCase()}_END`);
      if (kind === 'throw') calls[0].reject(new Error('late ended dispatch error'));
      else calls[0].resolve({ text: kind === 'skip' ? SKIP_REPLY : '' });
      await waitFor(() => logs.length > 0);
      assert.equal(meetings.get(room.id).status, 'ended');
      assert.equal(meetings.history(room.id).some(row => row.content === SKIP_REPLY), false);
      assert.equal(meetings.history(room.id).some(row => /递送失败/.test(row.content)), false);
      assert.ok(logs.some(entry => (kind === 'throw'
        ? /minutes dispatch failed: late ended dispatch error/.test(entry.text)
        : /discarded ended-cycle minutes reply length=/.test(entry.text))));
    });
  }
});

test('late partial minutes follow existing open, newer-closing, and ended ownership rules', async (t) => {
  await t.test('human cancellation leaves the half as ordinary open speech', async (subtest) => {
    const calls = [];
    const { meetings } = fixture(subtest, (id, prompt, options) => new Promise(resolve => {
      calls.push({ id, prompt, options, resolve });
    }));
    const room = meetings.create({ topic: 'late partial open', initiator: 'human', members: ['alpha'] });
    meetings.close(room.id, 'alpha');
    await waitFor(() => calls.length === 1);
    meetings.postHuman(room.id, 'CANCEL_BEFORE_PARTIAL');
    await waitFor(() => calls.length === 2);
    const historyLength = meetings.history(room.id).length;
    calls[0].resolve({ text: 'LATE_PARTIAL_OPEN', partial: true });
    await waitFor(() => meetings.history(room.id).some(row => row.content === 'LATE_PARTIAL_OPEN'));
    assert.equal(meetings.get(room.id).status, 'open');
    assert.equal(meetings.list()[0].closing, null);
    assert.equal(meetings.history(room.id).length, historyLength + 1);
    meetings.end(room.id, 'human', 'Open late partial stayed ordinary.');
    calls[1].resolve({ text: 'late ordinary turn' });
    await waitFor(() => meetings.running.size === 0);
  });

  await t.test('an older half cannot disturb the newer scribe', async (subtest) => {
    const clock = fakeClosingClock();
    const calls = [];
    const { meetings } = fixture(subtest, (id, prompt, options) => new Promise(resolve => {
      calls.push({ id, prompt, options, resolve });
    }), { closingClock: clock });
    const room = meetings.create({ topic: 'late partial newer closing', initiator: 'human', members: ['alpha', 'beta'] });
    meetings.close(room.id, 'alpha');
    await waitFor(() => calls.length === 1);
    clock.advance(10 * 60 * 1000);
    const betaClosing = meetings.close(room.id, 'beta').closing;
    await waitFor(() => calls.length === 2);
    const historyLength = meetings.history(room.id).length;
    calls[0].resolve({ text: 'LATE_PARTIAL_OLDER_SCRIBE', partial: true });
    await waitFor(() => meetings.history(room.id).some(row => row.content === 'LATE_PARTIAL_OLDER_SCRIBE'));
    assert.deepEqual(meetings.list()[0].closing, betaClosing);
    assert.equal(clock.pending(), 1);
    assert.equal(meetings.history(room.id).length, historyLength + 1);
    calls[1].resolve({ text: 'BETA_COMPLETE_MINUTES' });
    await waitFor(() => meetings.get(room.id).status === 'ended');
    assert.equal(meetings.get(room.id).conclusion, 'BETA_COMPLETE_MINUTES');
  });

  await t.test('initiator end discards the half and logs the ended cycle', async (subtest) => {
    const calls = [];
    const logs = [];
    const { meetings } = fixture(subtest, (id, prompt, options) => new Promise(resolve => {
      calls.push({ id, prompt, options, resolve });
    }), { logbook: { append: entry => logs.push(entry) } });
    const room = meetings.create({ topic: 'late partial ended', initiator: 'human', members: ['alpha'] });
    meetings.close(room.id, 'alpha');
    await waitFor(() => calls.length === 1);
    meetings.end(room.id, 'human', 'AUTHORITATIVE_END_AFTER_PARTIAL');
    calls[0].resolve({ text: 'LATE_PARTIAL_ENDED', partial: true });
    await waitFor(() => logs.some(entry => /discarded ended-cycle minutes reply/.test(entry.text)));
    assert.equal(meetings.history(room.id).some(row => row.content === 'LATE_PARTIAL_ENDED'), false);
    assert.equal(meetings.get(room.id).conclusion, 'AUTHORITATIVE_END_AFTER_PARTIAL');
  });
});

test('archive failure preserves the proposed minutes as ordinary speech and a second close appends only new discussion', async (t) => {
  const calls = [];
  const { meetings, dir } = fixture(t, (id, prompt, options) => new Promise(resolve => {
    calls.push({ id, prompt, options, resolve });
  }));
  const room = meetings.create({ topic: 'repeat minutes', initiator: 'human', members: ['alpha'] });

  fs.writeFileSync(path.join(dir, 'archives'), 'blocks archive directory');
  meetings.close(room.id, 'alpha');
  await waitFor(() => calls.length === 1);
  calls[0].resolve({ text: 'PRESERVED_ON_ARCHIVE_FAILURE' });
  await waitFor(() => meetings.list()[0].closing === null);
  assert.equal(meetings.get(room.id).status, 'paused');
  assert.ok(meetings.history(room.id).some(row => row.content === 'PRESERVED_ON_ARCHIVE_FAILURE'));
  assert.match(meetings.history(room.id).at(-1).content, /归档失败/);

  fs.rmSync(path.join(dir, 'archives'));
  meetings.close(room.id, 'alpha');
  await waitFor(() => calls.length === 2);
  calls[1].resolve({ text: 'FIRST_ARCHIVED_MINUTES' });
  await waitFor(() => meetings.get(room.id).status === 'ended');
  const file = meetings.get(room.id).archiveFile;
  const prefix = fs.readFileSync(file, 'utf8');

  meetings.postHuman(room.id, 'SECOND_DISCUSSION_UNIQUE');
  await waitFor(() => calls.length === 3);
  meetings.close(room.id, 'alpha');
  calls[2].resolve({ text: 'SECOND_IN_FLIGHT_UNIQUE' });
  await waitFor(() => calls.length === 4);
  assert.match(calls[3].prompt, /SECOND_DISCUSSION_UNIQUE/);
  assert.match(calls[3].prompt, /SECOND_IN_FLIGHT_UNIQUE/);
  assert.doesNotMatch(calls[3].prompt, /PRESERVED_ON_ARCHIVE_FAILURE|FIRST_ARCHIVED_MINUTES/);
  calls[3].resolve({ text: 'SECOND_ARCHIVED_MINUTES' });
  await waitFor(() => meetings.get(room.id).status === 'ended');
  const after = fs.readFileSync(file, 'utf8');
  assert.equal(after.slice(0, prefix.length), prefix);
  assert.match(after.slice(prefix.length), /### Conclusion\n\nSECOND_ARCHIVED_MINUTES/);
});

function claudeUserWrites(proc) {
  return proc.written
    .map(line => JSON.parse(line))
    .filter(message => message.type === 'user');
}

function localQueueFixture(t, { closingClock } = {}) {
  const { meetings, store, dir } = fixture(t, null, { closingClock });
  const processes = [];
  const cfg = normalizeAgent({
    id: 'alpha', displayName: 'Alpha', transport: 'local', runner: 'claude',
    workDir: dir, idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  });
  const runtime = new AgentRuntime(cfg, {
    dataDir: dir,
    spawn: () => {
      const proc = fakeClaudeProcess();
      processes.push(proc);
      return proc;
    },
  });
  meetings.manager.runtime = () => runtime;
  const hub = new GroupHub({ store, identity: meetings.identity, archive: { append() {} } });
  const dispatcher = createDispatcher({
    manager: meetings.manager, identity: meetings.identity, hub, workspace: {}, config: {},
  });
  meetings.dispatcher = dispatcher;
  return {
    meetings, runtime, processes,
    cleanup() {
      runtime.destroy();
      dispatcher.detach();
      hub.detach();
    },
  };
}

test('ordered turns queued behind local work do not start after pause or close', async (t) => {
  for (const action of ['pause', 'close']) {
    await t.test(action, async (subtest) => {
      const { meetings, runtime, processes, cleanup } = localQueueFixture(subtest);
      try {
        const direct = runtime.send('PRIVATE_WORK', { source: 'dm' });
        await waitFor(() => processes[0] && claudeUserWrites(processes[0]).length === 1);
        const room = meetings.create({ topic: 'queued speech', initiator: 'human', members: ['alpha'] });
        meetings.postHuman(room.id, 'QUEUED_ORDINARY_TURN');
        assert.equal(runtime.queue.length, 1);
        if (action === 'pause') meetings.pause(room.id);
        else meetings.close(room.id, 'alpha');

        processes[0].say({ type: 'result', result: 'PRIVATE_DONE' });
        await direct;
        if (action === 'close') {
          await waitFor(() => claudeUserWrites(processes[0]).length === 2);
          assert.equal(runtime.currentJob.opts.source, `meeting:${room.id}:minutes`);
          processes[0].say({ type: 'result', result: SKIP_REPLY });
          await waitFor(() => meetings.list()[0].closing === null);
        } else {
          await waitFor(() => meetings.running.size === 0 && runtime.queue.length === 0);
        }
        assert.equal(
          claudeUserWrites(processes[0]).some(write => JSON.stringify(write).includes('Reply with your contribution.')),
          false,
        );
      } finally {
        cleanup();
      }
    });
  }
});

test('a cancelled minutes request queued behind local work never starts', async (t) => {
  const { meetings, runtime, processes, cleanup } = localQueueFixture(t);
  try {
    const direct = runtime.send('PRIVATE_WORK', { source: 'dm' });
    await waitFor(() => processes[0] && claudeUserWrites(processes[0]).length === 1);
    const room = meetings.create({ topic: 'queued minutes', initiator: 'human', members: ['alpha'] });
    meetings.close(room.id, 'alpha');
    await waitFor(() => runtime.queue.length === 1);
    meetings.postHuman(room.id, 'CANCEL_QUEUED_MINUTES');
    meetings.pause(room.id);

    processes[0].say({ type: 'result', result: 'PRIVATE_DONE' });
    await direct;
    await waitFor(() => runtime.queue.length === 0 && runtime.currentJob === null);
    assert.equal(claudeUserWrites(processes[0]).length, 1);
  } finally {
    cleanup();
  }
});

test('a queued minutes request expires before dequeue and never reaches the process', async (t) => {
  const clock = fakeClosingClock();
  const { meetings, runtime, processes, cleanup } = localQueueFixture(t, { closingClock: clock });
  try {
    const direct = runtime.send('PRIVATE_WORK', { source: 'dm' });
    await waitFor(() => processes[0] && claudeUserWrites(processes[0]).length === 1);
    const room = meetings.create({ topic: 'queued minutes timeout', initiator: 'human', members: ['alpha'] });
    meetings.close(room.id, 'alpha');
    await waitFor(() => runtime.queue.length === 1);
    clock.advance(10 * 60 * 1000);
    assert.equal(meetings.list()[0].closing, null);
    assert.match(meetings.history(room.id).at(-1).content, /超时/);

    processes[0].say({ type: 'result', result: 'PRIVATE_DONE' });
    await direct;
    await waitFor(() => runtime.queue.length === 0 && runtime.currentJob === null);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(claudeUserWrites(processes[0]).length, 1);
  } finally {
    cleanup();
  }
});

test('pause preserves a mention queued behind private work', async (t) => {
  const { meetings, runtime, processes, cleanup } = localQueueFixture(t);
  try {
    const direct = runtime.send('PRIVATE_WORK', { source: 'dm' });
    await waitFor(() => processes[0] && claudeUserWrites(processes[0]).length === 1);
    const room = meetings.create({ topic: 'pause queued mention', initiator: 'human', members: ['alpha'] });
    meetings.postHuman(room.id, '@Alpha QUEUED_MENTION_AFTER_PAUSE');
    assert.equal(runtime.queue.length, 1);
    meetings.pause(room.id);

    processes[0].say({ type: 'result', result: 'PRIVATE_DONE' });
    await direct;
    await waitFor(() => runtime.currentJob?.opts.source === `meeting:${room.id}:mention`);
    assert.equal(claudeUserWrites(processes[0]).length, 2);
    assert.match(JSON.stringify(claudeUserWrites(processes[0])[1]), /QUEUED_MENTION_AFTER_PAUSE/);
    processes[0].say({ type: 'result', result: 'MENTION_SURVIVED_PAUSE' });
    await waitFor(() => meetings.history(room.id).some(row => row.content === 'MENTION_SURVIVED_PAUSE'));
    await waitFor(() => runtime.queue.length === 0 && runtime.currentJob === null);
  } finally {
    cleanup();
  }
});

test('a meeting turn queued behind local work is dropped if the meeting ends before dequeue', async (t) => {
  const { meetings, store, dir } = fixture(t, null);
  const processes = [];
  const cfg = normalizeAgent({
    id: 'alpha', displayName: 'Alpha', transport: 'local', runner: 'claude',
    workDir: dir, idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  });
  const runtime = new AgentRuntime(cfg, {
    dataDir: dir,
    spawn: () => {
      const proc = fakeClaudeProcess();
      processes.push(proc);
      return proc;
    },
  });
  meetings.manager.runtime = () => runtime;
  const hub = new GroupHub({ store, identity: meetings.identity, archive: { append() {} } });
  const dispatcher = createDispatcher({
    manager: meetings.manager, identity: meetings.identity, hub, workspace: {}, config: {},
  });
  meetings.dispatcher = dispatcher;

  try {
    const directMessage = runtime.send('Existing direct message', { source: 'dm' });
    await waitFor(() => processes.length === 1 && claudeUserWrites(processes[0]).length === 1);
    const room = meetings.create({ topic: 'stop before dequeue', initiator: 'human', members: ['alpha'] });
    meetings.postHuman(room.id, 'Discuss while the window is busy');
    assert.equal(runtime.queue.length, 1);

    meetings.end(room.id, 'human', 'Meeting finished.');
    processes[0].say({ type: 'result', result: 'Direct message finished' });
    await directMessage;
    await waitFor(() => meetings.running.size === 0);

    assert.equal(meetings.get(room.id).status, 'ended');
    assert.equal(runtime.queue.length, 0);
    assert.equal(claudeUserWrites(processes[0]).length, 1, 'the ended meeting prompt never reaches the process');
  } finally {
    runtime.destroy();
    dispatcher.detach();
    hub.detach();
  }
});

test('a queued mention owns tool posts only after the local window starts it', async (t) => {
  const { meetings, store, dir } = fixture(t, null);
  const processes = {};
  const localAgents = Object.fromEntries(['alpha', 'beta'].map((id) => [id, normalizeAgent({
    id, displayName: id, transport: 'local', runner: 'claude',
    workDir: dir, idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  })]));
  const runtimes = Object.fromEntries(Object.entries(localAgents).map(([id, cfg]) => (
    [id, new AgentRuntime(cfg, {
      dataDir: dir,
      spawn: () => {
        const proc = fakeClaudeProcess();
        processes[id] = proc;
        return proc;
      },
    })]
  )));
  meetings.manager.get = id => localAgents[id] || null;
  meetings.manager.runtime = id => runtimes[id];
  const hub = new GroupHub({ store, identity: meetings.identity, archive: { append() {} } });
  const dispatcher = createDispatcher({
    manager: meetings.manager, identity: meetings.identity, hub, workspace: {}, config: {},
  });
  meetings.dispatcher = dispatcher;

  try {
    const directMessage = runtimes.beta.send('Existing private work', { source: 'dm' });
    await waitFor(() => processes.beta && claudeUserWrites(processes.beta).length === 1);
    const room = meetings.create({ topic: 'queued owner', initiator: 'human', members: ['alpha', 'beta'] });
    meetings.postHuman(room.id, 'Start the ordered round');
    await waitFor(() => processes.alpha && claudeUserWrites(processes.alpha).length === 1);
    meetings.postHuman(room.id, '@Beta answer separately');
    assert.equal(runtimes.beta.currentJob.opts.source, 'dm');
    assert.equal(runtimes.beta.queue.length, 1);
    assert.equal(meetings.currentDelivery(room.id, 'beta'), undefined);

    meetings.postMember(room.id, 'beta', 'Aside from existing private work');
    assert.equal(meetings.currentDelivery(room.id, 'beta'), undefined);
    processes.beta.say({ type: 'result', result: 'Private work finished' });
    await directMessage;
    await waitFor(() => claudeUserWrites(processes.beta).length === 2);
    assert.equal(runtimes.beta.currentJob.opts.source, `meeting:${room.id}:mention`);
    assert.equal(meetings.currentDelivery(room.id, 'beta').kind, 'mention');

    processes.beta.say({ type: 'result', result: 'Actual mention answer' });
    await waitFor(() => meetings.mentions.size === 0);
    assert.deepEqual(
      meetings.history(room.id).map(row => row.content),
      ['Start the ordered round', '@Beta answer separately', 'Aside from existing private work', 'Actual mention answer'],
    );

    meetings.end(room.id, 'human', 'Queued ownership verified.');
    processes.alpha.say({ type: 'result', result: 'late alpha reply' });
    await waitFor(() => meetings.running.size === 0);
  } finally {
    for (const runtime of Object.values(runtimes)) runtime.destroy();
    dispatcher.detach();
    hub.detach();
  }
});

test('an earlier delivery cleanup cannot remove the next delivery owner', async (t) => {
  const { meetings, store, dir } = fixture(t, null);
  let process;
  const cfg = normalizeAgent({
    id: 'alpha', displayName: 'Alpha', transport: 'local', runner: 'claude',
    workDir: dir, idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  });
  const runtime = new AgentRuntime(cfg, {
    dataDir: dir,
    spawn: () => {
      process = fakeClaudeProcess();
      return process;
    },
  });
  meetings.manager.get = id => (id === 'alpha' ? cfg : null);
  meetings.manager.runtime = () => runtime;
  const hub = new GroupHub({ store, identity: meetings.identity, archive: { append() {} } });
  const dispatcher = createDispatcher({
    manager: meetings.manager, identity: meetings.identity, hub, workspace: {}, config: {},
  });
  meetings.dispatcher = dispatcher;

  try {
    const directMessage = runtime.send('Existing private work', { source: 'dm' });
    await waitFor(() => process && claudeUserWrites(process).length === 1);
    const room = meetings.create({ topic: 'owner handoff', initiator: 'human', members: ['alpha'] });
    meetings.postHuman(room.id, 'Start the ordered round');
    meetings.postHuman(room.id, '@Alpha also answer separately');
    assert.equal(runtime.queue.length, 2);
    assert.equal(meetings.currentDelivery(room.id, 'alpha'), undefined);

    process.say({ type: 'result', result: 'Private work finished' });
    await directMessage;
    await waitFor(() => runtime.currentJob?.opts.source === `meeting:${room.id}`);
    assert.equal(meetings.currentDelivery(room.id, 'alpha').kind, 'turn');
    process.say({ type: 'result', result: 'Regular answer' });
    await waitFor(() => runtime.currentJob?.opts.source === `meeting:${room.id}:mention`);
    assert.equal(meetings.currentDelivery(room.id, 'alpha').kind, 'mention');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(meetings.currentDelivery(room.id, 'alpha').kind, 'mention');

    meetings.postMember(room.id, 'alpha', SKIP_REPLY);
    assert.equal(meetings.get(room.id).status, 'open');
    assert.equal(meetings.get(room.id).nextMember, 0);
    assert.deepEqual(meetings.get(room.id).roundSeen, []);
    assert.deepEqual(meetings.get(room.id).roundSkips, []);
    process.say({ type: 'result', result: 'Tool post complete' });
    await waitFor(() => meetings.mentions.size === 0
      && runtime.currentJob?.opts.source === `meeting:${room.id}`);
    assert.deepEqual(
      meetings.history(room.id).map(row => row.content),
      ['Start the ordered round', '@Alpha also answer separately', 'Regular answer', SKIP_REPLY],
    );
    meetings.end(room.id, 'human', 'Owner handoff verified.');
    process.say({ type: 'result', result: 'late ordered reply' });
    await waitFor(() => meetings.running.size === 0);
  } finally {
    runtime.destroy();
    dispatcher.detach();
    hub.detach();
  }
});

test('ending writes one archive and later archive appends without changing its prefix', async (t) => {
  const { meetings, dir } = fixture(t, async () => ({ text: SKIP_REPLY }));
  const first = meetings.create({ topic: 'bad:/name*', initiator: 'human', members: ['alpha'] });
  const ended = meetings.end(first.id, 'human', 'Ship it.');
  const original = fs.readFileSync(ended.path, 'utf8');
  assert.match(original, new RegExp(END_MARKER));
  assert.match(original, /## Conclusion\n\nShip it\./);
  assert.doesNotMatch(path.basename(ended.path), /[:/*]/);

  meetings.postHuman(first.id, 'Follow-up evidence');
  await waitFor(() => meetings.get(first.id).status === 'paused');
  const appended = meetings.archive(first.id);
  const after = fs.readFileSync(appended.path, 'utf8');
  assert.equal(after.slice(0, original.length), original);
  assert.match(after.slice(original.length), /## Archived: 2026-09-25T01:00:/);
  assert.match(after.slice(original.length), /Follow-up evidence/);

  const second = meetings.create({ topic: 'bad:/name*', initiator: 'human', members: ['alpha'] });
  const duplicate = meetings.end(second.id, 'human', 'Second file.');
  assert.notEqual(duplicate.path, ended.path);
  assert.match(path.basename(duplicate.path), /-2\.md$/);
  assert.equal(path.dirname(duplicate.path), path.join(dir, 'archives'));
});

test('archive filesystem changes are compensated when the meeting transaction fails', async (t) => {
  const { meetings, store, dir } = fixture(t, async () => ({ text: SKIP_REPLY }));
  const room = meetings.create({ topic: 'atomic', initiator: 'human', members: ['alpha'] });
  const save = meetings.save.bind(meetings);
  meetings.save = () => { throw new Error('forced save failure'); };
  assert.throws(() => meetings.postHuman(room.id, 'Must not persist.'), /forced save failure/);
  assert.equal(store.msg.all.all(meetings.channel(room.id)).length, 0);
  assert.throws(() => meetings.end(room.id, 'human', 'Must not leak.'), /forced save failure/);
  assert.deepEqual(fs.existsSync(path.join(dir, 'archives')) ? fs.readdirSync(path.join(dir, 'archives')) : [], []);
  assert.equal(meetings.get(room.id).status, 'open');
  assert.equal(store.msg.all.all(meetings.channel(room.id)).length, 0);

  meetings.save = save;
  const ended = meetings.end(room.id, 'human', 'Committed.');
  const prefix = fs.readFileSync(ended.path, 'utf8');
  meetings.postHuman(room.id, 'new bytes');
  await waitFor(() => meetings.get(room.id).status === 'paused');
  meetings.save = () => { throw new Error('forced append failure'); };
  assert.throws(() => meetings.archive(room.id), /forced append failure/);
  assert.equal(fs.readFileSync(ended.path, 'utf8'), prefix);
});

test('meeting HTTP entry rejects terminal members and exposes isolated room history', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-meeting-http-'));
  cleanupDirs.push(dir);
  const tokenFile = path.join(dir, 'token.json');
  fs.writeFileSync(tokenFile, '{"token":"meeting-token"}');
  fs.chmodSync(tokenFile, 0o600);
  const roster = [
    { id: 'alpha', displayName: 'Alpha', transport: 'local', runner: 'exec', command: process.execPath, args: ['-e', ''] },
    { id: 'terminal', displayName: 'Terminal', transport: 'terminal', terminal: { adapter: 'fake' } },
  ];
  const agents = roster.map(normalizeAgent);
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({ agents: roster }));
  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'db.sqlite'),
    archivePath: path.join(dir, 'group.jsonl'), meetingsDir: path.join(dir, 'meetings'), tokenFile,
    projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    projects: [], workspaces: [], nudge: { enabled: false }, delivery: {},
    contextWatch: { enabled: false }, notify: { type: 'none' }, remoteBridge: { enabled: false },
  };
  const ctx = build({ config, agents, roster, agentsFile });
  const server = http.createServer(ctx.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    ctx.projectDocuments.detach();
    ctx.meetings.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.manager.destroyAll();
    await ctx.store.close();
    if (server.closeAllConnections) server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, route, body, token = 'meeting-token') => {
    const response = await fetch(base + route, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  const eventResponse = await fetch(`${base}/api/group/events`, {
    headers: { Authorization: 'Bearer meeting-token' },
  });
  const eventReader = eventResponse.body.getReader();
  const decoder = new TextDecoder();
  let eventBuffer = '';
  const nextGroupEvent = async () => {
    while (true) {
      const boundary = eventBuffer.indexOf('\n\n');
      if (boundary >= 0) {
        const block = eventBuffer.slice(0, boundary);
        eventBuffer = eventBuffer.slice(boundary + 2);
        const line = block.split('\n').find(entry => entry.startsWith('data: '));
        if (line) return JSON.parse(line.slice(6));
      } else {
        const chunk = await eventReader.read();
        if (chunk.done) throw new Error('group event stream closed');
        eventBuffer += decoder.decode(chunk.value, { stream: true });
      }
    }
  };
  assert.deepEqual(await nextGroupEvent(), { type: 'connected' });
  const nextMeetingRequestEvent = async () => {
    while (true) {
      const event = await nextGroupEvent();
      if (event.type === 'meeting_update') continue;
      assert.equal(event.type, 'meeting_request');
      return event;
    }
  };

  const filed = await call('POST', '/api/meeting-requests', {
    topic: 'Approval through HTTP', requester: 'alpha', members: ['alpha'], reason: 'Need approval.',
  });
  assert.equal(filed.status, 201);
  assert.equal(filed.body.request.status, 'pending');
  assert.deepEqual(await nextGroupEvent(), { type: 'meeting_request', request: filed.body.request });
  assert.deepEqual((await call('GET', '/api/meeting-requests')).body.requests, [filed.body.request]);

  const refused = await call('POST', '/api/meetings', {
    topic: 'unsupported', initiator: 'human', members: ['terminal'],
  });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'terminal_meeting_unsupported');

  const created = await call('POST', '/api/meetings', {
    topic: 'HTTP room', initiator: 'human', members: ['alpha'],
  });
  assert.equal(created.status, 201);
  const roomId = created.body.meeting.id;
  assert.deepEqual(await nextGroupEvent(), { type: 'meeting_update', id: roomId });
  const renamed = await call('PATCH', `/api/meetings/${roomId}`, { topic: '  Renamed HTTP room  ' });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.meeting.topic, 'Renamed HTTP room');
  assert.deepEqual(await nextGroupEvent(), { type: 'meeting_update', id: roomId });
  assert.equal(
    (await call('GET', '/api/meetings')).body.meetings.find(meeting => meeting.id === roomId).topic,
    'Renamed HTTP room',
  );
  assert.equal((await call('PATCH', '/api/meetings/missing', { topic: 'No room' })).status, 404);
  assert.equal((await call('PATCH', `/api/meetings/${roomId}`, { topic: '' })).status, 400);
  const addTerminal = await call('POST', `/api/meetings/${roomId}/members`, { member: 'terminal' });
  assert.equal(addTerminal.status, 409);
  assert.equal(addTerminal.body.code, 'terminal_meeting_unsupported');
  const ended = await call('POST', `/api/meetings/${roomId}/end`, { sender: 'human', conclusion: 'Done.' });
  assert.equal(ended.status, 200);
  assert.deepEqual(await nextGroupEvent(), { type: 'meeting_update', id: roomId });
  const archivedRename = await call('PATCH', `/api/meetings/${roomId}`, { topic: 'Too late' });
  assert.equal(archivedRename.status, 409);
  assert.equal(archivedRename.body.code, 'meeting_archived');
  const history = await call('GET', `/api/meetings/${roomId}/history`);
  assert.equal(history.status, 200);
  assert.deepEqual(history.body.messages.map(message => message.content), [END_MARKER]);
  assert.equal(ctx.store.msg.recent.all('group', 10).length, 0, 'meeting traffic never enters the default group');

  const deliveries = [];
  ctx.meetings.dispatcher = {
    deliverTo: (id, prompt, options) => new Promise(resolve => {
      if (options.onStart) options.onStart();
      deliveries.push({ id, prompt, options, resolve });
    }),
  };

  const approved = await call(
    'POST', `/api/meeting-requests/${filed.body.request.id}/approve`,
    { topic: 'Approved through HTTP', members: [] },
  );
  assert.equal(approved.status, 200);
  assert.equal(approved.body.request.status, 'approved');
  assert.equal(approved.body.room.initiator, 'alpha');
  assert.deepEqual(approved.body.room.members, ['alpha']);
  assert.deepEqual(
    await nextGroupEvent(),
    { type: 'meeting_update', id: approved.body.room.id },
  );
  assert.deepEqual(
    await nextMeetingRequestEvent(),
    { type: 'meeting_request', request: approved.body.request },
  );
  assert.deepEqual(
    (await call('GET', `/api/meeting-requests/${filed.body.request.id}`)).body.request,
    approved.body.request,
  );
  await waitFor(() => deliveries.length === 1);
  assert.equal(deliveries[0].id, 'alpha');
  assert.match(deliveries[0].prompt, /Need approval/);
  deliveries[0].resolve({ text: SKIP_REPLY });
  await waitFor(() => ctx.meetings.get(approved.body.room.id).status === 'paused');
  deliveries.length = 0;

  const second = await call('POST', '/api/meeting-requests', {
    topic: 'Reject through HTTP', requester: 'alpha', members: ['alpha'], reason: '',
  });
  assert.equal(second.status, 201);
  assert.deepEqual(
    await nextMeetingRequestEvent(),
    { type: 'meeting_request', request: second.body.request },
  );
  const rejected = await call(
    'POST', `/api/meeting-requests/${second.body.request.id}/reject`, { reason: 'Later.' },
  );
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.request.status, 'rejected');
  assert.deepEqual(
    await nextMeetingRequestEvent(),
    { type: 'meeting_request', request: rejected.body.request },
  );
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].id, 'alpha');
  assert.match(deliveries[0].prompt, /Later/);
  deliveries[0].resolve({ text: '' });
  deliveries.length = 0;
  assert.deepEqual((await call('GET', '/api/meeting-requests')).body.requests, []);
  assert.deepEqual(
    (await call('GET', '/api/meeting-requests/resolved?limit=1')).body.requests,
    [rejected.body.request],
  );
  assert.deepEqual(
    (await call('GET', `/api/meeting-requests/${second.body.request.id}`)).body.request,
    rejected.body.request,
  );
  await eventReader.cancel();

  const toolRoom = await call('POST', '/api/meetings', {
    topic: 'HTTP tool reply', initiator: 'human', members: ['alpha'],
  });
  const toolRoomId = toolRoom.body.meeting.id;
  await call('POST', `/api/meetings/${toolRoomId}/chat`, { message: '@Alpha answer through say' });
  await waitFor(() => deliveries.length === 1);
  const toolReply = await call('POST', `/api/meetings/${toolRoomId}/post`, {
    sender: 'alpha', content: SKIP_REPLY,
  });
  assert.equal(toolReply.status, 200);
  assert.equal(ctx.meetings.get(toolRoomId).nextMember, 0);
  assert.deepEqual(ctx.meetings.get(toolRoomId).roundSeen, []);
  deliveries[0].resolve({ text: 'Tool post complete' });
  await waitFor(() => deliveries.length === 2);
  assert.equal(deliveries[1].options.source, `meeting:${toolRoomId}`);
  const toolHistory = await call('GET', `/api/meetings/${toolRoomId}/history`);
  assert.deepEqual(toolHistory.body.messages.map(message => message.content), [
    '@Alpha answer through say', SKIP_REPLY,
  ]);
  await call('POST', `/api/meetings/${toolRoomId}/end`, {
    sender: 'human', conclusion: 'HTTP tool ownership verified.',
  });
  deliveries[1].resolve({ text: 'late ordered reply' });
  await waitFor(() => ctx.meetings.running.size === 0);

  const agentLed = await call('POST', '/api/meetings', {
    topic: 'agent led', initiator: 'alpha', members: ['alpha'],
  });
  const forbidden = await call('POST', `/api/meetings/${agentLed.body.meeting.id}/end`, {
    sender: 'human', conclusion: 'Not mine.',
  });
  assert.equal(forbidden.status, 403);
  const allowed = await call('POST', `/api/meetings/${agentLed.body.meeting.id}/end`, {
    sender: 'alpha', conclusion: 'Mine.',
  });
  assert.equal(allowed.status, 200);

  ctx.meetings.dispatcher = {
    async deliverTo(id, prompt, options) {
      if (options.onStart) options.onStart();
      return { text: SKIP_REPLY };
    },
  };
  const scopedToken = ctx.scopedTokens.create('alpha');
  const phoneToken = ctx.phoneKeys.pair(ctx.phoneKeys.createCode().code, 'Meeting Phone').token;
  const phoneRoom = await call('POST', '/api/meetings', {
    topic: 'phone controls', initiator: 'human', members: ['alpha'],
  });
  for (const route of ['pause', 'close']) {
    const response = await call('POST', `/api/meetings/${phoneRoom.body.meeting.id}/${route}`,
      route === 'close' ? { scribe: 'alpha' } : {}, scopedToken);
    assert.equal(response.status, 403, `scoped window cannot ${route}`);
  }
  assert.equal((await call(
    'POST', `/api/v1/meetings/${phoneRoom.body.meeting.id}/pause`, {}, phoneToken,
  )).status, 200);
  assert.equal((await call(
    'POST', `/api/v1/meetings/${phoneRoom.body.meeting.id}/close`, { scribe: 'alpha' }, phoneToken,
  )).status, 200);
  const scopedEnd = await call('POST', `/api/meetings/${phoneRoom.body.meeting.id}/end`, {
    conclusion: 'A scribe is still not the initiator.',
  }, scopedToken);
  assert.equal(scopedEnd.status, 403);

  const appRoom = await call('POST', '/api/meetings', {
    topic: 'app controls', initiator: 'human', members: ['alpha'],
  });
  assert.equal((await call('POST', `/api/meetings/${appRoom.body.meeting.id}/pause`, {})).status, 200);
  assert.equal((await call(
    'POST', `/api/meetings/${appRoom.body.meeting.id}/close`, { scribe: 'alpha' },
  )).status, 200);
});
