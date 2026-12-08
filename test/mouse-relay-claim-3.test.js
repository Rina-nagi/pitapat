'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { relayRig, direct, untilDone } = require('./fixtures/mouse-relay-rig.cjs');

test('a private Telegram message received by the home claims its local main in the same user-message transaction', async t => {
  const telegram = new EventEmitter();
  telegram.available = true;
  telegram.status = id => ({ available: true, state: 'connected', username: `bot-${id}`, bound: id === 'h1' });
  telegram.send = async () => true;
  telegram.disconnect = () => ({ available: true, state: 'disconnected' });
  const h = await relayRig(t, { homeDeps: { telegram } });
  await h.enable(true);
  await direct(h, h.body, 'b1', 'MEMBER-BEFORE-TELEGRAM-CLAIM');
  await h.reply('b1');
  telegram.emit('message', { agent: 'h1', text: 'PHONE-CLAIMS-HOME', attachments: [], updateId: 1412, chatId: 7 });
  await untilDone(() => h.prompts.some(row => row.id === 'h1' && row.text.includes('PHONE-CLAIMS-HOME')), 'the real Telegram listener writes her phone message to the home stdin');
  assert.deepEqual(await h.active(), { device: null, windowId: 'h1' });
  const message = (await h.home.call('GET', '/api/agent/h1/history?limit=100')).body.messages
    .find(row => row.role === 'user' && row.content === 'PHONE-CLAIMS-HOME');
  assert.ok(message, 'the home history readback includes the phone user line');
  assert.equal(h.prompts.some(row => row.id === 'b1' && row.text.includes('PHONE-CLAIMS-HOME')), false);
  assert.equal(h.commands().length, 1);
  await h.reply('h1');
});
