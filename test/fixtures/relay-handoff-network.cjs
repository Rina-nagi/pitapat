'use strict';

const fs = require('node:fs');
const http = require('node:http');
const assert = require('node:assert/strict');
const { relayRig, direct, carried, untilDone } = require('./mouse-relay-rig.cjs');
const { write } = require('./relay-handoff-write.cjs');

class HandoffWire {
  constructor(home, connection) {
    this.home = home;
    this.connection = connection;
    this.events = [];
    this.gates = new Set();
    this.pending = new Set();
    this.offline = false;
    this.next = null;
    this.server = http.createServer((request, response) => {
      const pending = this.forward(request, response).catch(() => response.destroy());
      this.pending.add(pending);
      pending.finally(() => this.pending.delete(pending));
    });
  }

  async start(t) {
    await new Promise(resolve => this.server.listen(0, '127.0.0.1', resolve));
    this.base = `http://127.0.0.1:${this.server.address().port}`;
    for (const method of ['get', 'post']) {
      const call = this.connection[method].bind(this.connection);
      t.mock.method(this.connection, method, (base, endpoint, ...args) => call(
        /^\/api\/agent\/[^/]+\/relay-handoff$/.test(endpoint) ? this.base : base, endpoint, ...args));
    }
    return this;
  }

  hold(method, phase) {
    assert.equal(this.next, null);
    assert.ok(['GET', 'POST'].includes(method));
    assert.ok(['before', 'after'].includes(phase));
    let release;
    const gate = { method, phase, arrived: false, wait: new Promise(resolve => { release = resolve; }), release: () => release() };
    this.next = gate;
    this.gates.add(gate);
    return gate;
  }

  async forward(request, response) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const event = { method: request.method, path: request.url, body: raw.length ? JSON.parse(raw.toString('utf8')) : null };
    this.events.push(event);
    if (this.offline && request.method === 'POST') {
      event.disconnected = true;
      request.socket.destroy();
      return;
    }
    const gate = this.next?.method === request.method ? this.next : null;
    if (gate) {
      this.next = null;
      gate.arrived = true;
      gate.event = event;
      if (gate.phase === 'before') await gate.wait;
    }
    const result = await fetch(new URL(request.url, this.home.base), { method: request.method,
      headers: { Authorization: request.headers.authorization, 'Content-Type': 'application/json' },
      ...(request.method === 'GET' ? {} : { body: raw }) });
    const body = Buffer.from(await result.arrayBuffer());
    event.status = result.status;
    if (gate?.phase === 'after') {
      gate.result = JSON.parse(body.toString('utf8'));
      await gate.wait;
    }
    if (gate) this.gates.delete(gate);
    const headers = {};
    for (const name of ['content-type', 'cache-control']) {
      const value = result.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    response.writeHead(result.status, headers);
    response.end(body);
  }

  async close() {
    for (const gate of this.gates) gate.release();
    this.server.closeAllConnections();
    await Promise.allSettled([...this.pending]);
    await new Promise(resolve => this.server.close(resolve));
  }
}

async function seed(t, options = {}) {
  let wire;
  t.after(() => wire?.close());
  const h = await relayRig(t, { bodyWindows: ['b1', 'b2'], ...options });
  wire = await new HandoffWire(h.home, h.body.bridge.connection).start(t);
  await h.enable(true);
  await direct(h, h.home, 'h1', 'OLD-HOME-USER');
  await h.reply('h1');
  await write(h, h.home, 'h1', 'OLD-HOME-SUMMARY');
  await untilDone(() => h.home.ctx.identity.relay.latestHandoff(h.mouse)?.text === 'OLD-HOME-SUMMARY',
    'the initial home handoff is genuinely saved');
  await direct(h, h.body, 'b1', 'BODY-BEFORE-CUT');
  await h.reply('b1');
  assert.ok(wire.events.some(row => row.method === 'GET' && row.status === 200));
  return { ...h, wire };
}

const saved = h => h.home.ctx.identity.relay.latestHandoff(h.mouse);
const metadata = file => JSON.parse(fs.readFileSync(`${file}.relay.json`, 'utf8'));

async function offlineWrite(h) {
  h.wire.offline = true;
  const file = await write(h, h.body, 'b1', 'BODY-OFFLINE-SUMMARY');
  await untilDone(() => h.wire.events.some(row => row.disconnected), 'the real POST reached the proxy and its socket was disconnected');
  assert.equal(metadata(file).sent, false);
  assert.match(fs.readFileSync(file, 'utf8'), /BODY-OFFLINE-SUMMARY/);
  assert.equal(saved(h).text, 'OLD-HOME-SUMMARY');
  return file;
}

const UNREADABLE_CUT_BOUNDARIES = {
  'invalid JSON': null,
  'legacy empty window': { homeDmId: 'legacy-receipt', windowId: '' },
  'legacy empty receipt': { homeDmId: '', windowId: 'mouse-m-b1' },
};

async function unreadableCut(t, reason, hasHome) {
  const boundary = UNREADABLE_CUT_BOUNDARIES[reason];
  const h = await seed(t), file = await offlineWrite(h);
  if (!hasHome) { await h.enable(false); await h.enable(true); }
  const original = metadata(file);
  const broken = boundary ? JSON.stringify({ ...original, boundary: { ...original.boundary, ...boundary } }) : '{PRIVATE-BROKEN-CUT';
  fs.writeFileSync(`${file}.relay.json`, broken);
  h.wire.offline = false;
  h.wire.events.length = 0;
  await direct(h, h.body, 'b2', 'CURRENT-BROKEN-CUT');
  const context = await carried(h.body, 'b2');
  assert.match(context, hasHome ? /OLD-HOME-SUMMARY/ : /BODY-OFFLINE-SUMMARY/);
  assert.doesNotMatch(context, hasHome ? /BODY-OFFLINE-SUMMARY|CURRENT-BROKEN-CUT/ : /OLD-HOME-SUMMARY|CURRENT-BROKEN-CUT/);
  assert.deepEqual(h.wire.events.map(row => row.method), ['GET']);
  assert.equal(fs.readFileSync(`${file}.relay.json`, 'utf8'), broken);
  await h.reply('b2');
}

module.exports = { seed, saved, metadata, offlineWrite, unreadableCut };
