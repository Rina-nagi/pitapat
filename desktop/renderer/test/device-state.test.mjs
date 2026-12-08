import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { deviceHarness, flush } from './device-harness.mjs';
const composer = (h, id) => h.nodes(id).find(node => node.props.onAddFiles)?.props;
const messages = (h, id) => h.nodes(id).filter(node => node.props.message).map(node => node.props.message.text);
const group = async (h, id) => {
  h.select(id);
  h.nodes(id).find(node => node.type === 'button' && node.props['aria-pressed'] !== undefined && React.Children.toArray(node.props.children)[0] === 'group').props.onClick();
  h.nodes(id).find(node => node.type === 'button' && node.props.className?.split(' ').includes('session')).props.onClick();
  h.nodes(id); await flush(); return h.nodes(id).find(node => node.props.onAnswerMeeting).props;
};

test('substituting only the device source runs two real App/state instances; A.x messages never enter B.x', async t => {
  const h = await deviceHarness(); t.after(h.close); await h.choose('A'); await h.choose('B');
  h.event('A', { type: 'chunk', text: 'only A output' });
  assert.ok(messages(h, 'A').includes('only A output'));
  assert.ok(!messages(h, 'B').includes('only A output'));
  assert.equal(h.nodes('A')[0].props.hidden, false); assert.equal(h.nodes('B')[0].props.hidden, true);
  assert.ok(h.connections.includes('A') && h.connections.includes('B'));
});

test('same-name window drafts and attachments stay device-owned when switching away and back', async t => {
  const h = await deviceHarness(); t.after(h.close); await h.choose('A'); await h.choose('B');
  const file = new File(['draft'], 'A-note.txt');
  composer(h, 'A').onChange('A unfinished'); composer(h, 'A').onAddFiles([file]);
  h.select('B'); assert.equal(composer(h, 'B').value, ''); assert.equal(composer(h, 'B').attachments.length, 0);
  composer(h, 'B').onChange('B unfinished'); h.select('A');
  assert.equal(composer(h, 'A').value, 'A unfinished'); assert.equal(composer(h, 'A').attachments[0].file, file);
  assert.equal(composer(h, 'B').value, 'B unfinished');
  const keys = ['A', 'B'].map(id => h.nodes(id).find(node => node.props.onAddFiles).key);
  assert.notEqual(keys[0], keys[1]);
});

test('A backend down disconnects only A; B keeps its stream and receives output', async t => {
  const h = await deviceHarness(); t.after(h.close); await h.choose('A'); await h.choose('B');
  const b = h.streams.get('B:/api/agent/x/events');
  await h.state('A', 'backend_down');
  assert.equal(h.nodes('A').find(node => node.props.id === 'x' && node.props.onSelect).props.status, 'error');
  assert.equal(composer(h, 'A').disabled, true); assert.equal(composer(h, 'B').disabled, false);
  assert.equal(h.streams.get('B:/api/agent/x/events'), b);
  h.select('B');
  h.event('B', { type: 'chunk', text: 'B still online' });
  assert.ok(messages(h, 'B').includes('B still online')); assert.ok(!messages(h, 'A').includes('B still online'));
});

test('A recovery refreshes only A without changing B connection, stream or avatar cache', async t => {
  const h = await deviceHarness(); t.after(h.close); await h.choose('A'); await h.choose('B');
  const count = () => h.requests.filter(request => request.id === 'B').length;
  const before = count(), connections = h.connections.filter(id => id === 'B').length, closed = h.closed.filter(key => key.startsWith('B:')).length;
  const b = h.streams.get('B:/api/agent/x/events'), groupB = h.streams.get('B:/api/group/events');
  await h.state('A', 'backend_down'); const reads = h.requests.filter(request => request.id === 'A').length;
  await h.state('A', 'ready'); await flush();
  assert.ok(h.requests.filter(request => request.id === 'A').length > reads);
  assert.equal(count(), before); assert.equal(h.connections.filter(id => id === 'B').length, connections);
  assert.equal(h.streams.get('B:/api/agent/x/events'), b); assert.equal(h.streams.get('B:/api/group/events'), groupB);
  assert.equal(h.closed.filter(key => key.startsWith('B:')).length, closed);
});

test('same-id orders and meetings remain distinct; approving A changes no B state or write', async t => {
  const h = await deviceHarness(); t.after(h.close);
  assert.equal(h.nodes('A').find(node => node.props.orders).props.orders[0].title, 'A order');
  assert.equal(h.nodes('B').find(node => node.props.orders).props.orders[0].title, 'B order');
  const a = await group(h, 'A'), b = await group(h, 'B');
  assert.equal(a.meetingRequests[0].topic, 'A meeting'); assert.equal(b.meetingRequests[0].topic, 'B meeting');
  await a.onAnswerMeeting('same', { decision: 'approve' }); await flush();
  assert.equal(h.nodes('A').find(node => node.props.onAnswerMeeting).props.meetingRequests[0].status, 'approved');
  assert.equal(h.nodes('B').find(node => node.props.onAnswerMeeting).props.meetingRequests[0].status, 'pending');
  assert.equal(h.requests.filter(request => request.options.method === 'POST').length, 1);
  assert.equal(h.requests.find(request => request.options.method === 'POST').id, 'A');
});
