'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { writeHandoffProducts } = require('../../src/lib/handoff-product-write');
const { productsForWindow } = require('../../src/lib/handoff-products');
const { createHandoffRequest } = require('../../src/lib/session-handoff');
const { piRpc } = require('./pi-fixture');

async function write(h, member, id, text, beforeReply = () => {}) {
  const manager = member.ctx.manager, config = manager.get(id), runtime = manager.runtime(id);
  const now = Date.now(), appRoot = path.resolve(__dirname, '../..');
  const requests = productsForWindow(config).map(product => ({ product,
    request: createHandoffRequest(config, runtime, { fsImpl: fs, now: () => now, appRoot, startedAt: now, product }) }));
  const proc = h.processes.get(id), token = runtime.beginSessionChange();
  assert.ok(token);
  const reply = row => {
    if (row.type !== 'prompt') return;
    const selected = requests.find(({ request }) => row.message.includes(request.handoffPath));
    if (!selected) return;
    const body = selected.product.role === 'opening' ? text : 'NOT-THE-OPENING';
    fs.mkdirSync(path.dirname(selected.request.handoffPath), { recursive: true });
    fs.writeFileSync(selected.request.handoffPath, body);
    beforeReply(selected);
    queueMicrotask(() => { proc.say(piRpc.messageEnd(body)); proc.say(piRpc.agentSettled()); });
  };
  proc.on('stdin-message', reply);
  try {
    const result = await writeHandoffProducts(manager, config, runtime, { fsImpl: fs, now: () => now,
      appRoot, startedAt: now, sessionFile: null, prewritten: null, deadline: now + 30000,
      sessionChangeToken: token, progress: () => {} });
    assert.equal(result.opening.error, undefined);
    assert.ok(h.prompts.some(row => row.id === id && row.text.includes(result.opening.request.handoffPath)));
    return result.opening.request.handoffPath;
  } finally { proc.off('stdin-message', reply); runtime.endSessionChange(token); }
}

module.exports = { write };
