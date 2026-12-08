'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { pair, addSide, until, ITEM } = require('./home-memory-fixture.cjs');
const { piRpc } = require('./fixtures/pi-fixture');
const { PREFIX, ASK, library, calls, rounds, chat } = require('./home-memory-recall-fixture.cjs');

for (const blockedBy of ['插话回null', 'prepare后占窗']) test(`C005副窗${blockedBy}：同句带走原块、不重取、家只记一轮`, async t => {
  const { home, peer, scope } = await pair(t);
  const windowId = await addSide(home, peer);
  const client = await peer.client(windowId);
  assert.equal((await client.callTool({ name: 'memory_add', arguments: ITEM })).isError, undefined);
  assert.equal(peer.ctx.homeBridge.recordDmSent(windowId).recorded, true);
  const runtime = peer.ctx.manager.runtime(windowId);
  const delivery = peer.ctx.homeBridge.delivery;
  const hold = '占着窗口的上一轮';
  let process, work, released = false, rejected = false;
  peer.onPrompt = (proc, request) => {
    if (!request.message.includes(hold)) return;
    process = proc;
    proc.say({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: request.message }] } });
    return false;
  };
  const release = () => {
    if (!process || released) return;
    released = true;
    process.say(piRpc.messageEnd('上一轮结束。'));
    process.say(piRpc.agentEnd());
    process.say(piRpc.agentSettled());
  };
  const start = () => {
    work = runtime.send(hold, blockedBy === '插话回null'
      ? { caller: 'dm:home', homeReply: 'dm', source: 'background', showReply: true } : { caller: 'dm' });
    void work.catch(() => {});
  };
  if (blockedBy === '插话回null') {
    start();
    await until(() => process && runtime.canInterject({ source: 'background', caller: 'dm:home' }), 'active home dm turn');
    const interject = runtime.interject.bind(runtime);
    t.mock.method(runtime, 'interject', (...args) => {
      if (rejected) return interject(...args);
      rejected = true;
      release();
      return null;
    });
  } else {
    const eligible = delivery.decision.eligible.bind(delivery.decision);
    t.mock.method(delivery.decision, 'eligible', (...args) => {
      const result = eligible(...args);
      if (!result && work) rejected = true;
      return result;
    });
    home.intercept = (req, res) => {
      if (req.url.endsWith('/memory/recall')) res.once('finish', () => { if (!work) start(); });
      return false;
    };
  }
  try {
    assert.equal((await home.request('POST', '/api/agent/seat/chat', { message: ASK })).status, 200);
    await until(() => rejected && process, 'prepared dm did not start');
    if (blockedBy === 'prepare后占窗') {
      assert.equal(rounds(home, scope).length, 1);
      assert.equal(calls(home), 1);
      assert.ok(!peer.prompts.some(text => text.includes(ASK)));
      release();
    }
    const prompt = await until(() => peer.prompts.find(text => text.includes(ASK)), 'same queued dm starts');
    await work;
    t.diagnostic(JSON.stringify({ blockedBy, requests: calls(home), rounds: rounds(home, scope).length,
      hasPrefix: prompt.includes(PREFIX), hasEntry: prompt.includes('橙色风铃') }));
    assert.ok(prompt.includes(PREFIX));
    assert.match(prompt, /橙色风铃/);
    assert.equal(calls(home), 1);
    assert.equal(rounds(home, scope).length, 1);
  } finally {
    release();
  }
});

