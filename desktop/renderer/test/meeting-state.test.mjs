import test from 'node:test';
import assert from 'node:assert/strict';
import { failOnConsoleErrors } from './dom-harness.mjs';
import { crewHarness } from './crew-harness.mjs';

failOnConsoleErrors();
const deferred = () => Promise.withResolvers();
const meeting = (id = 'meeting/1', status = 'pending') => ({ id, topic: 'Planning', requester: 'one', members: ['one', 'two'], reason: 'Agree on next steps', status, createdAt: '2026-01-01T00:00:00Z', resolvedAt: status === 'pending' ? null : '2026-01-01T00:01:00Z', decisionReason: status === 'rejected' ? 'Later' : null, meetingId: status === 'approved' ? 'room-1' : null });
const posts = h => h.requests.filter(request => request.options.method === 'POST');
// A thrown error with a status is the backend's answer; without one it is the network failing.
const answer = async read => { try { return Response.json(await read()); } catch (error) { if (error.status) return Response.json({ error: error.message, code: error.code }, { status: error.status }); throw error; } };

// The real hook on the real device client. The group stream waits for the first groupState('connected');
// after that 'connected' is the stream dropping and coming back, and 'reconnecting' is it dropping.
async function harness(t) {
  let meetingReply, meetingError, meetings = [], resolvedMeetings = [], resolvedReply, resolvedError, details = new Map(), detailReplies = new Map(), meetingAnswer = async () => ({ request: meeting('meeting/1', 'approved') }), group = 'held';
  const reply = ({ route, options }) => {
    if (route === '/api/meeting-requests') { const held = meetingReply; meetingReply = null; return answer(() => held ? held.promise : meetingError ? Promise.reject(meetingError) : structuredClone({ requests: meetings })); }
    if (route === '/api/meeting-requests/resolved') { const held = resolvedReply; resolvedReply = null; return answer(() => held ? held.promise : resolvedError ? Promise.reject(resolvedError) : structuredClone({ requests: resolvedMeetings })); }
    if (route.startsWith('/api/meeting-requests/') && options.method !== 'POST') {
      const id = decodeURIComponent(route.slice('/api/meeting-requests/'.length)), held = detailReplies.get(id); detailReplies.delete(id);
      return answer(async () => { if (held) return held.promise; if (details.has(id)) return { request: structuredClone(details.get(id)) }; throw Object.assign(new Error('Request unavailable'), { status: 404 }); });
    }
    if (route.startsWith('/api/meeting-requests/')) return answer(() => meetingAnswer(route, options));
    if (route === '/api/agents/status') return Response.json({});
  };
  const h = await crewHarness(t, { reply, holdGroup: true });
  return Object.assign(h, {
    setMeetings(value) { meetings = value; },
    setResolved(value) { resolvedMeetings = value; },
    holdResolved() { resolvedReply = deferred(); return resolvedReply; },
    failResolved(error) { resolvedError = error; },
    setDetail(request) { details.set(request.id, request); },
    holdDetail(id) { const held = deferred(); detailReplies.set(id, held); return held; },
    holdMeetings() { meetingReply = deferred(); return meetingReply; },
    failMeetings(error) { meetingError = error; },
    setMeetingAnswer(fn) { meetingAnswer = fn; },
    serverState: state => h.roster({ state: state === 'restarting' ? 'connecting' : state }),
    async groupState(state) {
      if (state !== 'connected') { await h.groupDrop(); group = 'down'; return; }
      if (group === 'held') await h.openGroup(); else { if (group === 'up') await h.groupDrop(); await h.groupReconnect(); }
      group = 'up';
    },
    resolve: (held, value) => h.run(() => held.resolve(value)),
  });
}


test('initial connection backfills pending requests and exposes the group stream plus one agent feed', async t => {
 const h=await harness(t);h.setMeetings([meeting()]);await h.run();assert.equal(h.crew().meetingRequestsReady,false);
 await h.groupState('connected');assert.equal(h.crew().meetingRequestsReady,true);assert.equal(h.crew().meetingRequests.length,1);assert.deepEqual([...h.world.streams.keys()].sort(),['local:/api/agents/events','local:/api/group/events']);
 await h.groupEvent({type:'meeting_request',request:meeting()});assert.equal(h.crew().meetingRequests.length,1);
 await h.groupEvent({type:'meeting_request',request:meeting('other')});assert.equal(h.crew().meetingRequests.length,2);
});
test('SSE resolution wins over a stale list and a delayed pending event cannot revive it',async t=>{
 const h=await harness(t);const held=h.holdMeetings();await h.groupState('connected');
 await h.groupEvent({type:'meeting_request',request:meeting('meeting/1','rejected')});
 await h.resolve(held,{requests:[meeting()]});await h.groupEvent({type:'meeting_request',request:meeting()});
 assert.equal(h.crew().meetingRequests[0].status,'rejected');assert.equal(h.crew().meetingRequests[0].decisionReason,'Later');assert.equal(h.crew().meetingRequestsReady,true);
});
test('disconnect disables writes, reconnect restores pending and marks missing outcomes without guessing',async t=>{
 const h=await harness(t);h.setMeetings([meeting()]);await h.groupState('connected');await h.groupState('reconnecting');
 await assert.rejects(h.call(crew=>crew.answerMeeting('meeting/1',{decision:'approve'})),/确认申请状态/);assert.equal(posts(h).length,0);
 h.setMeetings([meeting('new')]);await h.groupState('connected');assert.equal(h.crew().meetingRequests.find(r=>r.id==='meeting/1').status,'resolved');assert.equal(h.crew().meetingRequests.find(r=>r.id==='new').status,'pending');
 await h.groupEvent({type:'meeting_request',request:meeting('meeting/1','approved')});assert.equal(h.crew().meetingRequests.find(r=>r.id==='meeting/1').status,'approved');
});
test('approval, edited approval and optional rejection use exact endpoints and never send requester overrides',async t=>{
 const h=await harness(t);h.setMeetings([meeting()]);await h.groupState('connected');
 for(const [id,payload,expected] of [['a/b',{decision:'approve'},{}],['edit',{decision:'approve',topic:'Changed',members:['one'],requester:'other'},{topic:'Changed',members:['one']}],['reject',{decision:'reject',reason:'Later'},{reason:'Later'}],['no-reason',{decision:'reject'},{}]]){
  await h.groupEvent({type:'meeting_request',request:meeting(id)});h.setMeetingAnswer(async()=>({request:meeting(id,payload.decision==='approve'?'approved':'rejected')}));
  await h.call(crew=>crew.answerMeeting(id,payload));const call=posts(h).at(-1);assert.equal(call.route,`/api/meeting-requests/${encodeURIComponent(id)}/${payload.decision}`);assert.deepEqual(JSON.parse(call.options.body),expected);assert.notEqual(h.crew().meetingRequests.find(r=>r.id===id).status,'pending');
 }
});
test('double answers share one POST; network failures retry and semantic conflicts retire without inventing a decision',async t=>{
 const h=await harness(t);h.setMeetings([meeting()]);await h.groupState('connected');const held=deferred();h.setMeetingAnswer(()=>held.promise);
 const [first,second]=await h.run(()=>{const crew=h.crew();return [crew.answerMeeting('meeting/1',{decision:'approve'}),crew.answerMeeting('meeting/1',{decision:'reject'})];});assert.equal(first,second);assert.equal(posts(h).length,1);
 const offline=assert.rejects(first,/Offline/);const lists=h.requests.filter(r=>r.route==='/api/meeting-requests').length;await h.run(()=>held.reject(Error('Offline')));await offline;assert.equal(h.crew().meetingRequests[0].status,'pending');assert.equal(h.requests.filter(r=>r.route==='/api/meeting-requests').length,lists+1);
 h.setMeetingAnswer(async()=>{throw Object.assign(Error('Handled'),{status:409,code:'meeting_request_not_pending'})});h.setMeetings([]);await assert.rejects(h.call(crew=>crew.answerMeeting('meeting/1',{decision:'approve'})),/Handled/);assert.equal(h.crew().meetingRequests[0].status,'resolved');
 await assert.rejects(h.call(crew=>crew.answerMeeting('meeting/1',{decision:'approve'})),/确认申请状态/);
});
test('unknown member validation errors do not retire the request',async t=>{
 const h=await harness(t);h.setMeetings([meeting()]);await h.groupState('connected');h.setMeetingAnswer(async()=>{throw Object.assign(Error('Unknown member'),{status:404,code:'unknown_window'})});
 await assert.rejects(h.call(crew=>crew.answerMeeting('meeting/1',{decision:'approve'})),/Unknown member/);await h.run();assert.equal(h.crew().meetingRequests[0].status,'pending');
});
test('failed/malformed snapshots stay disabled and polling retries; disconnected old reads cannot re-enable',async t=>{
 const h=await harness(t);h.failMeetings(Error('Read failed'));await h.groupState('connected');assert.equal(h.crew().meetingRequestsReady,false);assert.equal(h.crew().notice,'Read failed');
 h.failMeetings(null);h.setMeetings([meeting()]);await h.poll();assert.equal(h.crew().meetingRequestsReady,true);
 const old=h.holdMeetings();await h.groupState('connected');await h.groupState('reconnecting');await h.resolve(old,{requests:[meeting()]});assert.equal(h.crew().meetingRequestsReady,false);
 const malformed=h.holdMeetings();await h.groupState('connected');await h.resolve(malformed,{requests:null});assert.equal(h.crew().meetingRequestsReady,false);assert.match(h.crew().notice,/暂时无法读取/);
});
test('server restarting invalidates a pending read and resolved events cannot be overwritten by late POST replies',async t=>{
 const h=await harness(t);h.setMeetings([meeting()]);await h.groupState('connected');const held=deferred();h.setMeetingAnswer(()=>held.promise);
 let post;await h.run(()=>{post=h.crew().answerMeeting('meeting/1',{decision:'approve'});});await h.groupEvent({type:'meeting_request',request:meeting('meeting/1','rejected')});await h.run(async()=>{held.resolve({request:meeting('meeting/1','approved')});await post;});assert.equal(h.crew().meetingRequests[0].status,'rejected');
 const read=h.holdMeetings();await h.groupState('connected');await h.serverState('restarting');await h.resolve(read,{requests:[meeting()]});assert.equal(h.crew().meetingRequestsReady,false);
});

test('a malformed POST response is not acknowledged as success', async t => {
 const h=await harness(t);h.setMeetings([meeting()]);await h.groupState('connected');h.setMeetingAnswer(async()=>({request:{id:'meeting/1',status:'approved'}}));
 await assert.rejects(h.call(crew=>crew.answerMeeting('meeting/1',{decision:'approve'})),/审批结果尚未确认/);await h.run();assert.equal(h.crew().meetingRequests[0].status,'pending');
});


test('fresh App restores recent approved and rejected cards with room id, reason and resolution time', async t => {
 const h=await harness(t);h.setMeetings([meeting('pending')]);h.setResolved([meeting('approved','approved'),meeting('rejected','rejected')]);await h.groupState('connected');
 const cards=h.crew().meetingRequests;assert.equal(cards.length,3);assert.equal(cards.find(r=>r.id==='approved').meetingId,'room-1');assert.equal(cards.find(r=>r.id==='rejected').decisionReason,'Later');assert.ok(cards.find(r=>r.id==='approved').resolvedAt);
});
test('reconnect repairs an offline decision outside the recent page by its encoded id', async t => {
 const h=await harness(t);h.setMeetings([meeting('old/?#')]);await h.groupState('connected');await h.groupState('reconnecting');h.setMeetings([]);h.setDetail(meeting('old/?#','approved'));await h.groupState('connected');
 assert.equal(h.crew().meetingRequests[0].status,'approved');assert.equal(h.crew().meetingRequests[0].meetingId,'room-1');assert.ok(h.requests.some(r=>r.route==='/api/meeting-requests/old%2F%3F%23'));
});
test('semantic conflict immediately reads its real decision instead of waiting for an event', async t => {
 const h=await harness(t);h.setMeetings([meeting()]);await h.groupState('connected');h.setDetail(meeting('meeting/1','rejected'));h.setMeetingAnswer(async()=>{throw Object.assign(Error('Handled'),{code:'meeting_request_not_pending',status:409})});
 await assert.rejects(h.call(crew=>crew.answerMeeting('meeting/1',{decision:'approve'})));await h.run();assert.equal(h.crew().meetingRequests[0].status,'rejected');assert.equal(h.crew().meetingRequests[0].decisionReason,'Later');
});
test('late individual read cannot replace a resolution received while it was pending', async t => {
 const h=await harness(t);h.setMeetings([meeting()]);await h.groupState('connected');await h.groupState('reconnecting');h.setMeetings([]);const held=h.holdDetail('meeting/1');await h.groupState('connected');await h.groupEvent({type:'meeting_request',request:meeting('meeting/1','rejected')});await h.resolve(held,{request:meeting('meeting/1','approved')});assert.equal(h.crew().meetingRequests[0].status,'rejected');
});
test('failed recent read retries without dropping cached cards; stale recent data cannot overwrite a new decision', async t => {
 const h=await harness(t);h.setResolved([meeting('old','approved')]);await h.groupState('connected');h.failResolved(Error('Recent unavailable'));await h.groupState('connected');assert.equal(h.crew().meetingRequestsReady,false);assert.equal(h.crew().meetingRequests[0].id,'old');
 h.failResolved(null);const held=h.holdResolved();await h.poll();await h.groupEvent({type:'meeting_request',request:meeting('new','rejected')});await h.resolve(held,{requests:[]});assert.equal(h.crew().meetingRequests.find(r=>r.id==='new').status,'rejected');assert.equal(h.crew().meetingRequestsReady,true);
});
test('failed single read retries and preserves unknown status until a real result arrives',async t=>{
 const h=await harness(t);h.setMeetings([meeting()]);await h.groupState('connected');h.setMeetings([]);await h.groupState('connected');assert.equal(h.crew().meetingRequests[0].status,'resolved');h.setDetail(meeting('meeting/1','approved'));await h.poll();assert.equal(h.crew().meetingRequests[0].status,'approved');
});

test('default group preserves every meeting id revision and connection revision for room refresh', async t => {
 const h = await harness(t); await h.groupState('connected');
 const connected = h.crew().meetingUpdates.connection;
 await h.groupEvent({ type: 'meeting_update', id: 'a' }); await h.groupEvent({ type: 'meeting_update', id: 'b' }); await h.groupEvent({ type: 'meeting_update', id: 'a' });
 assert.deepEqual(JSON.parse(JSON.stringify(h.crew().meetingUpdates.ids)), { a: 2, b: 1 });
 await h.groupState('reconnecting'); assert.ok(h.crew().meetingUpdates.connection > connected);
 const offline = h.crew().meetingUpdates; await h.groupState('connected'); assert.ok(h.crew().meetingUpdates.connection > offline.connection);
 // A dropped stream delivers nothing until it is back; while the device restarts the stream stays open, and what arrives on it does not count.
 await h.serverState('restarting'); const restarting = h.crew().meetingUpdates; await h.groupEvent({ type: 'meeting_update', id: 'a' }); assert.equal(h.crew().meetingUpdates, restarting);
});

test('project changes and reconnects invalidate documents; disconnect disables project writes',async t=>{
 const h=await harness(t);await h.run();assert.equal(h.crew().projectsReady,false);
 await h.groupState('connected');const first=h.crew().projectRevision;assert.equal(h.crew().projectsReady,true);
 await h.groupEvent({type:'project_documents_changed',project:'Desk',document:'feature-map.md'});assert.equal(h.crew().projectRevision,first+1);
 await h.groupState('reconnecting');assert.equal(h.crew().projectsReady,false);const offline=h.crew().projectRevision;
 await h.groupState('connected');assert.equal(h.crew().projectsReady,true);assert.ok(h.crew().projectRevision>offline);
 // While the device restarts the stream stays open; a change arriving on it does not count.
 await h.serverState('restarting');assert.equal(h.crew().projectsReady,false);const restarting=h.crew().projectRevision;await h.groupEvent({type:'project_documents_changed',project:'Desk',document:null});assert.equal(h.crew().projectRevision,restarting);
});
