import test from 'node:test';
import assert from 'node:assert/strict';
import { historyMessages, reconcileHistory } from '../src/messages.js';
import { releaseLoginHeld, roomEvent } from '../src/roomEvents.js';
import { failOnConsoleErrors } from './dom-harness.mjs';
import { crewHarness } from './crew-harness.mjs';

failOnConsoleErrors();
const posts = h => h.requests.filter(request => request.options.method === 'POST');
// happy-dom never loads images; a browser fails to decode these few placeholder bytes, so shrinking falls back to the original file.
const undecodable = new WeakSet();
const body = request => JSON.parse(request.options.body);

async function harness(t, { status = { one: { state: 'idle' } } } = {}) {
  let error, attachmentReply = async () => new Response(new Blob(['png'], { type: 'image/png' }));
  const reply = async ({ route, url, options }) => {
    if (options.method === 'POST' && (route.endsWith('/chat') || route.includes('/session/') || route === '/api/meetings')) return error ? Response.json({ error: error.message }, { status: 400 }) : Response.json({ ok: true });
    if (route.endsWith('/attachment')) return attachmentReply(url);
    if (route === '/api/agents/status') return Response.json(status);
    if (route === '/api/workspaces') return Response.json({ workspaces: [] });
    if (route.endsWith('/history')) return Response.json({ messages: [] });
    if (route.endsWith('/sessions')) return Response.json({ sessions: [] });
  };
  if (!undecodable.has(t)) { undecodable.add(t); t.mock.method(HTMLImageElement.prototype, 'src', function () { queueMicrotask(() => this.dispatchEvent(new Event('error'))); }, { setter: true }); }
  const h = await crewHarness(t, { reply, device: { capabilities: [] } });
  return Object.assign(h, { fail: value => { error = value; }, setAttachmentReply: fn => { attachmentReply = fn; } });
}
const failRead = t => t.mock.method(FileReader.prototype, 'readAsDataURL', function () { queueMicrotask(() => this.onerror(new Event('error'))); });

test('attachment-only chat encodes original binary and MIME, text-only payload remains compatible', async t => {
  const h = await harness(t), bytes = Uint8Array.from([0, 255, 65, 128]);
  assert.equal(await h.call(crew => crew.send('window/name', '', [{ file: new File([bytes], 'image.png', { type: 'image/png' }) }, { file: new File(['note'], 'notes.xyz') }])), true);
  const [chat] = posts(h); assert.equal(chat.route, '/api/agent/window%2Fname/chat'); const sent = body(chat); assert.equal(sent.message, ''); assert.equal(sent.attachments[0].name, 'image.png'); assert.equal(sent.attachments[0].data, Buffer.from(bytes).toString('base64')); assert.equal(sent.attachments[0].type, 'image/png'); assert.equal(sent.attachments[1].type, 'application/octet-stream');
  assert.equal(sent.clientMessageId, h.crew().rooms['window/name'].messages[0].clientMessageId);
  await h.call(crew => crew.send('group', 'hello', [], true)); assert.equal(posts(h)[1].route, '/api/group/chat'); assert.deepEqual(body(posts(h)[1]), { message: 'hello' });
});
test('mobile bang text and session selection use only their canonical request routes', async t => {
  const h = await harness(t); assert.equal(await h.call(crew => crew.send('one', '!ls')), true); assert.equal(posts(h)[0].route, '/api/agent/one/chat'); assert.equal(body(posts(h)[0]).message, '!ls');
  assert.equal(await h.call(crew => crew.changeSession('one', 'exact-local-id')), true); assert.equal(posts(h)[1].route, '/api/agents/one/session/switch'); assert.equal(body(posts(h)[1]).localSessionId, 'exact-local-id');
  assert.equal(await h.call(crew => crew.changeSession('one')), true); assert.equal(posts(h)[2].route, '/api/agents/one/session/new'); assert.deepEqual(body(posts(h)[2]), {});
  assert.ok(h.requests.every(request => !request.route.includes('/shell')));
});
test('mobile text and selected image share one chat body with original bytes', async t => {
  const h = await harness(t), bytes = Uint8Array.from([137, 80, 78, 71, 0, 255]), sentAt = h.requests.length;
  assert.equal(await h.call(crew => crew.send('one', 'phone words', [{ id: 'image-one', file: new File([bytes], 'phone.png', { type: 'image/png' }) }])), true);
  assert.equal(posts(h).length, 1); assert.equal(h.requests[sentAt], posts(h)[0], 'nothing is requested before the one chat body'); assert.equal(posts(h)[0].route, '/api/agent/one/chat');
  const sent = body(posts(h)[0]); assert.equal(sent.message, 'phone words'); assert.equal(sent.attachments.length, 1); assert.equal(sent.attachments[0].data, Buffer.from(bytes).toString('base64')); assert.equal(sent.attachments[0].name, 'phone.png');
});
test('server rejection reason reaches the notice verbatim and failed encoding never sends partial files', async t => {
  const h = await harness(t); h.fail(new Error('fixture server limit: too many files')); assert.equal(await h.call(crew => crew.send('one', 'keep this', [{ file: new File(['data'], 'data.txt') }])), false); assert.equal(h.crew().notice, 'fixture server limit: too many files');
  const failedRoom = h.crew().rooms.one, failed = failedRoom.messages[0]; assert.equal(failed.text, 'keep this'); assert.equal(failed.sendFailed, 'fixture server limit: too many files'); assert.equal(failed.localOnly, true); assert.equal(failedRoom.activity, null); assert.equal(failedRoom.pendingSend, null);
  const broken = await harness(t), quiet = broken.requests.length; const reads = failRead(t); assert.equal(await broken.call(crew => crew.send('one', '', [{ file: new File(['data'], 'data.txt') }])), false); reads.mock.restore(); assert.equal(reads.mock.callCount(), 1); assert.equal(broken.requests.length, quiet); assert.match(broken.crew().notice, /无法读取附件/);
  const group = await harness(t); assert.equal(await group.call(crew => crew.send('group', '', [{ file: new File(['data'], 'data.txt') }], true)), true); assert.equal(posts(group)[0].route, '/api/group/chat'); assert.equal(body(posts(group)[0]).attachments[0].name, 'data.txt');
  await group.call(crew => crew.loadAttachment('group', { path: '/uploads/image.png' }, true)); assert.equal(group.requests.at(-1).url.href, 'http://127.0.0.1:41001/api/group/attachment?path=%2Fuploads%2Fimage.png');
});

test('successful direct send has one optimistic user row and waits before the first backend event', async t => {
  const h = await harness(t); assert.equal(await h.call(crew => crew.send('one', 'hello')), true);
  const room = h.crew().rooms.one, messages = room.messages; assert.equal(messages.length, 1); assert.equal(messages[0].text, 'hello'); assert.equal(messages[0].sendFailed, undefined); assert.equal(messages[0].localOnly, undefined);
  assert.equal(room.activity.phase, 'waiting_model'); assert.equal(room.activity.endedAt, null); assert.equal(room.pendingSend.id, messages[0].clientMessageId);
  const session = roomEvent(room, { type: 'session', sessionId: 'provider-session' }); assert.equal(session.pendingSend.id, room.pendingSend.id); assert.equal(session.activity.phase, 'waiting_model'); assert.equal(session.activity.endedAt, null);
  const tool = roomEvent(session, { type: 'tool', phase: 'start', id: 'tool-1', name: 'bash' }); assert.equal(tool.pendingSend, null); assert.equal(tool.activity.phase, 'running_tool'); assert.equal(tool.activity.tools[0].status, 'running');
});
test('login expiry keeps a sent message through locked snapshots and the failed turn, then resumes on unlock or real progress', async t => {
  const h = await harness(t, { status: { one: { state: 'idle', login: { needed: true, since: '2026-10-23T10:00:00Z' } } } }); assert.equal(await h.call(crew => crew.send('one', 'hold this')), true);
  const room = h.crew().rooms.one; assert.equal(room.activity, undefined); assert.equal(room.pendingSend, undefined); assert.equal(room.messages[0].loginHeld, '2026-10-23T10:00:00Z');
  const busy = roomEvent(room, { type: 'state', state: 'busy' }); assert.equal(busy.messages[0].loginHeld, room.messages[0].loginHeld);
  const snapshot = roomEvent(busy, { type: 'status', context: null }); const locked = releaseLoginHeld(snapshot, { needed: true, since: room.messages[0].loginHeld }, Date.parse('2026-10-23T10:00:30Z')); assert.equal(locked.messages[0].loginHeld, room.messages[0].loginHeld);
  for (const event of [{ type: 'failure', message: 'authentication failed' }, { type: 'error', text: 'authentication failed' }, { type: 'done' }, { type: 'flow', turn: true, kind: 'error', text: 'authentication failed' }]) assert.equal(roomEvent(locked, event).messages[0].loginHeld, room.messages[0].loginHeld);
  const released = releaseLoginHeld(locked, null, Date.parse('2026-10-23T10:01:00Z')); assert.equal(released.messages[0].loginHeld, undefined); assert.equal(released.activity.phase, 'waiting_model'); assert.equal(released.pendingSend.id, room.messages[0].clientMessageId);
  const progressed = roomEvent(room, { type: 'activity', phase: 'thinking' }); assert.equal(progressed.messages[0].loginHeld, undefined); assert.equal(progressed.activity.phase, 'thinking');
});
test('persisted user metadata retains the client message identity used by queue snapshots', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const rows = [{ role: 'user', content: 'queued', ts: '2026-01-01T00:00:00Z', metadata: JSON.stringify({ clientMessageId: id }) }];
  const messages = historyMessages(rows, 'one'); assert.equal(messages[0].clientMessageId, id);
  const queued = reconcileHistory(rows, [{ id, clientMessageId: id, role: 'user', text: 'queued', date: rows[0].ts, phase: 'done', optimistic: true, queueAhead: 2 }], 'one');
  assert.equal(queued[0].clientMessageId, id); assert.equal(queued[0].queueAhead, 2);
});
test('history image requests keep Bearer in headers, scope the window and encode the path; failures propagate', async t => {
  const h = await harness(t); const blob = await h.call(crew => crew.loadAttachment('one/two', { path: '/workspace/uploads/a #?.png' })); assert.equal(await blob.text(), 'png'); const read = h.requests.at(-1); assert.equal(read.url.href, 'http://127.0.0.1:41001/api/agent/one%2Ftwo/attachment?path=%2Fworkspace%2Fuploads%2Fa%20%23%3F.png'); assert.equal(read.options.headers.Authorization, 'Bearer fixture-local'); assert.equal(read.options.redirect, 'error'); assert.ok(!read.url.href.includes('fixture-local'));
  h.setAttachmentReply(async () => Response.json({ error: 'attachment not found' }, { status: 404 })); await assert.rejects(h.call(crew => crew.loadAttachment('other', { path: '/missing' })), /attachment not found/);
});
test('metadata attachment lists survive reloads and distinguish empty-text messages at the same timestamp', () => {
  const attachment = path => ({ name: 'photo.png', type: 'image/png', size: 12, path });
  const row = path => ({ role: 'user', content: '', ts: '2026-01-01T00:00:00Z', metadata: JSON.stringify({ attachments: [attachment(path)] }) });
  const rows = [row('/one'), row('/two')], messages = historyMessages(rows, 'one'); assert.notEqual(messages[0].id, messages[1].id); assert.equal(messages[1].attachments[0].path, '/two');
  assert.equal(reconcileHistory(rows, messages, 'one').length, 2);
  const live = { ...messages[1], id: 'live', savedKey: undefined, marker: 'second' }; const result = reconcileHistory(rows, [live], 'one'); assert.equal(result.length, 2); assert.equal(result[1].marker, 'second'); assert.equal(result[0].marker, undefined);
  assert.deepEqual(historyMessages([{ ...rows[0], metadata: 'bad json' }], 'one')[0].attachments, []);
});

test('sidebar human meeting creation maps topic and ordered roster; server errors reach the form', async t => {
  const h = await harness(t); await h.call(crew => crew.requestMeeting({ topic: 'Navigation', members: ['host', 'guest'] }));
  assert.equal(posts(h)[0].route, '/api/meetings'); assert.deepEqual(body(posts(h)[0]), { topic: 'Navigation', initiator: 'human', members: ['host', 'guest'] });
  h.fail(new Error('not allowed')); await assert.rejects(h.call(crew => crew.requestMeeting({ topic: 'Later', members: ['host'] })), /not allowed/);
});
