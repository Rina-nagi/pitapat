'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const path = require('node:path');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const createRoundsRouter = require('../src/routes/rounds');
const RetractService = require('../src/lib/retract-service');

test('regenerate broadcasts removed before delivery and before either response', async t => {
  const original = RetractService.prototype.retract;
  RetractService.prototype.retract = async (_id, _messageId, _operation, onRemoved) => {
    const removed = { text: 'again', attachments: [], rounds: 1, manifest: { messageIds: [5] } };
    await onRemoved(removed);
    return removed;
  };
  t.after(() => { RetractService.prototype.retract = original; });
  for (const ok of [true, false]) await t.test(ok ? 'delivered' : 'delivery failed', async t => {
    const { root } = temporaryRoot(t);
    const order = [];
    const app = express();
    app.use(express.json());
    app.use(createRoundsRouter({ manager: { get: () => ({}), instances: new Map() }, store: {}, conversationArchive: {}, dbPath: path.join(root, 'test.db'),
      agentBroadcast: (_id, event) => { assert.equal(event.type, 'rounds:removed'); order.push('broadcast'); },
      sendMessage: async () => { order.push('send'); return { ok }; } }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/agent/local/rounds/regenerate`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messageId: 5 }),
    });
    order.push('response');
    assert.equal(response.status, ok ? 200 : 500);
    const body = await response.json();
    if (!ok) assert.equal(body.code, 'regenerate_send_failed');
    assert.deepEqual(order, ['broadcast', 'send', 'response']);
  });
});
