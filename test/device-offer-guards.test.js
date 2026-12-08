const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { createRequireToken } = require('../src/lib/require-token');
const { createDeviceOffersRouter } = require('../src/routes/device-offers');

for (const [method, route] of [['GET', '/api/device-offers'], ['DELETE', '/api/device-offers/offer']]) {
  test(`device-key gate blocks ${method} before the offer handler`, () => {
    let status, calls = 0;
    const req = { method, url: route, originalUrl: route, path: route, headers: { authorization: 'Bearer device-key' } };
    const res = { status(value) { status = value; return this; }, json() { return this; } };
    const gate = createRequireToken({ loadToken: () => 'server-key', deviceKeys: {
      authenticate: token => token === 'device-key' ? { id: 'device-a', name: 'a' } : null,
      trackConnection() {},
    } });
    if (gate(req, res)) calls++;
    assert.equal(status, 403);
    assert.equal(calls, 0);
  });

  test(`offer route independently blocks ${method} for a device identity`, async t => {
    let calls = 0;
    const offers = { list() { calls++; return []; }, remove() { calls++; return true; } };
    const app = express();
    app.use(createDeviceOffersRouter({ offers, requireToken: (req, _res, next) => {
      req.mousecrewAuth = { kind: 'device', deviceKeyId: 'device-a' };
      next();
    } }));
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, { method });
    assert.equal(response.status, 403);
    assert.equal(calls, 0);
  });
}
