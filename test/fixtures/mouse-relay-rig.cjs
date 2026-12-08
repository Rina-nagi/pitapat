'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { rig, direct, group, untilDone } = require('./mouse-origin-routing-rig.cjs');
const findPiSessionFile = require('../../src/lib/pi-session-file');
const readPiConversation = require('../../kit/import/readPiConversation');
const { createOwnerWake } = require('../../src/lib/order-hold');
const bus = require('../../src/lib/event-bus');
const normalizeHomeGroup = require('../../src/lib/normalizeHomeGroup');

async function relayRig(t, options = {}) {
  const h = await rig(t, { companion: true, homeOrigin: true, relay: true, ...options });
  assert.equal(h.home.ctx.conversationArchive.backfill({ created: true }).ready, true);
  const endpoint = `/api/mouse-bodies/${h.mouse}/relay`;
  const enable = async enabled => {
    const response = await h.home.call('PATCH', endpoint, { enabled });
    assert.equal(response.status, 200);
    await h.body.push();
    return response.body;
  };
  const active = async () => {
    const response = await h.home.call('GET', endpoint);
    assert.equal(response.status, 200);
    return response.body.active;
  };
  const commands = () => {
    const file = path.join(h.home.dir, 'device-commands.json');
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).filter(row => row.name === 'mouse-relay-stop')
      .map(row => h.home.ctx.deviceCommands.read(row.id)) : [];
  };
  return { ...h, endpoint, enable, active, commands };
}

async function carried(member, id) {
  const manager = member.ctx.manager, cfg = manager.get(id), runtime = manager.runtime(id);
  const conversation = await readPiConversation(findPiSessionFile(fs, cfg.pi.sessionDir, runtime.sessionId));
  return conversation.messages.map(row => row.text).join('\n');
}

async function pullStop(h) {
  await h.body.bridge.commands.poll(h.body.bridge.controller);
  await untilDone(() => h.body.ctx.manager.companionActive().relayStop.pending.has(h.mouse), 'the real stop handler has begun waiting');
}

function homeOnlyWake(h) {
  const wake = createOwnerWake(h.home.ctx.identity);
  return (...args) => {
    const foreign = [...h.homeListeners].flatMap(([event, home]) => bus.rawListeners(event)
      .filter(listener => !home.includes(listener)).map(listener => [event, listener]));
    for (const [event, listener] of foreign) bus.removeListener(event, listener);
    try { return wake(...args); }
    finally { for (const [event, listener] of foreign) bus.on(event, listener); }
  };
}

async function mixedRig(t) {
  const h = await relayRig(t, { bodyExtras: true, homeGroup: { room: 'group-dev', name: '家群', members: [] } });
  await h.enable(true);
  await direct(h, h.body, 'b1', 'MIXED-CLAIM');
  await h.reply('b1');
  await h.body.push();
  const bridge = h.body.bridge;
  assert.ok(bridge.rosterPush.relayFor(h.mouse));
  assert.equal(bridge.rosterPush.relayFor('mouse-other'), null);
  const got = marker => h.prompts.filter(row => row.text.includes(marker)).map(row => row.id).sort();
  const send = async marker => {
    const content = `@梅 @另鼠 ${marker}`;
    assert.equal((await h.home.call('POST', '/api/group/chat', { message: content })).status, 200);
    const row = h.home.ctx.hub.history(200).find(row => row.content === content);
    return { row, key: normalizeHomeGroup(row, 'history', bridge.orderPrefixes).key };
  };
  await send('MIXED-CONTROL');
  await untilDone(() => got('MIXED-CONTROL').length === 2, 'the same mixed call normally reaches both real stdin');
  assert.deepEqual(got('MIXED-CONTROL'), ['b1', 'z-other']);
  await h.reply('b1');
  await h.reply('z-other');
  return { h, bridge, got, send };
}

module.exports = { relayRig, mixedRig, carried, pullStop, homeOnlyWake, direct, group, untilDone };
