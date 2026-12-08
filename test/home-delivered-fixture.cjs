'use strict';

const assert = require('node:assert/strict');
const { getHomeDelivered } = require('../src/lib/HomeDelivered');
const { normalizeAgent } = require('../src/config');
const { until } = require('./linked-archive-move-fixture.cjs');

function delivery(h) {
  const result = getHomeDelivered(h.peer.ctx.homeBridge);
  assert.ok(result, '真实后台组装已启动送达服务，不在测试里另装');
  assert.ok(result.scope());
  return result;
}

async function search(h, q, extra = {}) {
  const response = await h.peer.request('GET', '/api/messages/search?' + new URLSearchParams({ q, ...extra }));
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body;
}

function local(h, content) {
  return h.peer.ctx.store.db.prepare('SELECT * FROM messages WHERE channel = ? AND content = ? ORDER BY id DESC LIMIT 1')
    .get('dm-member-window', content);
}

function known(h, row) {
  const service = delivery(h), { pairKey } = require('../src/lib/home-dm-matches');
  return service.index.inspect(service.scope().home, 'home-window', 'dm-member-window',
    [{ id: row.id, key: pairKey(row) }]).known.has(row.id);
}

async function done(h, content, showReply = true) {
  h.peer.ctx.manager.emit('done', { agent: 'member-window', text: content, caller: 'dm:home', background: true, showReply });
  await until(() => local(h, content));
  return local(h, content);
}

async function drain(h) {
  const service = delivery(h);
  service.backfill.connection({ connected: true });
  await until(() => !service.backfill.running);
  assert.deepEqual(service.index.batch(service.scope().home, 'home-window', 'dm-member-window', 1), [], '持久断点已越过本批');
}

function unavailableMatches({ home }) {
  home.intercept = (req, res) => {
    if (!new URL(req.url, home.base).pathname.endsWith('/history/matches')) return false;
    res.writeHead(503, { 'Content-Type': 'application/json' }); res.end('{"error":"offline"}'); return true;
  };
}

async function mouseAddress(h) {
  const original = h.peer.ctx.manager.get('member-window'), mouse = original.workspaceIdentity.id;
  assert.equal(h.peer.ctx.manager.add(normalizeAgent({ ...original, id: 'mouse-address-window',
    homeIdentity: { id: mouse, name: 'Mouse main address', aliases: [] } }, h.peer.ctx.config.workspaces)), true);
  await until(() => h.home.ctx.manager.get(mouse));
  return mouse;
}

module.exports = { delivery, search, local, known, done, drain, unavailableMatches, mouseAddress, until };
