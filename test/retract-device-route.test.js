'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const path = require('node:path');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const createRoundsRouter = require('../src/routes/rounds');

test('round routes check device ownership even without the outer token gate', async t => {
  const { root } = temporaryRoot(t);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.mousecrewAuth = { kind: 'device', deviceKeyId: 'device-one' };
    req.deviceLocalNames = () => ['local'];
    req.deviceBindings = () => [
      { id: 'device-one', binding: { entries: [{ id: 'owned' }] } },
      { id: 'device-two', binding: { entries: [{ id: 'other' }] } },
    ];
    next();
  });
  app.use(createRoundsRouter({ manager: { get: () => ({ transport: 'remote', runner: 'pi' }), instances: new Map() },
    store: { msg: { all: { all: () => [{ id: 1 }] } }, db: { prepare: () => ({ get: (_channel, id) => id === 1 ? { id } : undefined }) } },
    conversationArchive: {}, dbPath: path.join(root, 'test.db'),
    agentBroadcast: () => {}, sendMessage: async () => ({ ok: true }) }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  for (const id of ['other', 'local', 'owned']) {
    for (const [method, suffix] of [['GET', '?from=1'], ['POST', '/retract'], ['POST', '/regenerate']]) {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/agent/${id}/rounds${suffix}`, {
        method, ...(method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messageId: 1 }) } : {}),
      });
      assert.equal(response.status, id === 'owned' ? (method === 'GET' ? 200 : 409) : 403, `${id} ${method} ${suffix}`);
      const body = await response.json();
      if (id !== 'owned') assert.deepEqual(body, { error: 'forbidden' });
      else if (method === 'GET') assert.deepEqual(body, { rounds: [], reason: 'unsupported_window' });
      else assert.equal(body.code, 'unsupported_window');
    }
  }
});
