const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const DmAttachments = require('../src/lib/dm-attachments');
const { createAttachmentsRouter } = require('../src/routes/attachments');
const { createRequireToken, ScopedTokenRegistry } = require('../src/lib/require-token');
const { createApiV1 } = require('../src/lib/api-v1');

async function listen(t, app) {
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    if (server.closeAllConnections) server.closeAllConnections();
    server.close(resolve);
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

function setup() {
  const scopedTokens = new ScopedTokenRegistry();
  const windowToken = scopedTokens.create('window-a');
  const phoneKeys = {
    authenticate(token) {
      return token === 'phone-token' ? { id: 'phone-a', name: 'Fixture Phone' } : null;
    },
    trackConnection() {},
  };
  const gate = createRequireToken({ loadToken: () => 'server-token', scopedTokens, phoneKeys });
  const requireToken = (req, res, next) => {
    if (gate(req, res, new URL(req.originalUrl || req.url, 'http://localhost').pathname)) next();
  };
  const app = express();
  app.use(createApiV1());
  app.use(createAttachmentsRouter({ requireToken }));
  return { app, windowToken };
}

async function get(base, token, route = '/api/attachments/limits') {
  const headers = token === undefined ? {} : { Authorization: `Bearer ${token}` };
  const response = await fetch(base + route, { headers });
  return { status: response.status, body: response.status === 200 ? await response.json() : null };
}

test('GET /api/attachments/limits reports the same numbers DmAttachments enforces', async (t) => {
  const { app } = setup();
  const base = await listen(t, app);
  const { status, body } = await get(base, 'server-token');
  assert.equal(status, 200);
  assert.deepEqual(body, {
    count: DmAttachments.LIMITS.count,
    fileBytes: DmAttachments.LIMITS.fileBytes,
    totalBytes: DmAttachments.LIMITS.totalBytes,
    requestBytes: DmAttachments.REQUEST_BYTES,
    imageTypes: [...DmAttachments.IMAGE_TYPES],
  });
});

test('GET /api/attachments/limits lets the phone key in, refuses window tokens and strangers', async (t) => {
  const { app, windowToken } = setup();
  const base = await listen(t, app);
  assert.equal((await get(base, 'phone-token', '/api/v1/attachments/limits')).status, 200);
  assert.equal((await get(base, windowToken)).status, 403);
  assert.equal((await get(base, 'wrong-token')).status, 401);
  assert.equal((await get(base, undefined)).status, 401);
});
