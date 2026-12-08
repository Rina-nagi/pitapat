'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { relayRig, direct, carried, untilDone } = require('./fixtures/mouse-relay-rig.cjs');
const { createFakeProcess, piRpc } = require('./fixtures/pi-fixture');
const { productsForWindow } = require('../src/lib/handoff-products');
const { writeHandoffProducts } = require('../src/lib/handoff-product-write');
const { write } = require('./fixtures/relay-handoff-write.cjs');

const workText = marker => `这是测试窗 ${marker}\n\n## 正在做\n${marker}\n\n## 不属于哪件事的话\n无\n\n## 手上还有\n无\n\n## 想到但没深入的\n无`;

function persistUser(runtime, id, text) {
  const file = runtime.currentSessionFile(), rows = fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(row => JSON.parse(row));
  const timestamp = Date.now();
  fs.appendFileSync(file, JSON.stringify({ type: 'message', id, parentId: rows.length > 1 ? rows.at(-1).id : null,
    timestamp: new Date(timestamp).toISOString(), message: { role: 'user', content: [{ type: 'text', text }], timestamp } }) + '\n');
}

for (const [removeStoredSource, holdOriginal] of [[false, false], [true, false], [false, true]]) test('the manager-created real prewriter freezes coverage at start, sends nothing while ready, and publishes its committed opening'
  + (removeStoredSource ? ' after a deleted body loses only its own saved handoff' : holdOriginal
    ? ' without covering an original the model has not accepted' : ''), { timeout: 45000 }, async t => {
  const h = await relayRig(t);
  await h.enable(true);
  await direct(h, h.body, 'b1', 'BODY-BEFORE-PREWRITE');
  await h.reply('b1');
  await write(h, h.body, 'b1', 'PREVIOUS-BODY-SUMMARY');
  await untilDone(() => h.home.ctx.identity.relay.latestHandoff(h.mouse)?.text === 'PREVIOUS-BODY-SUMMARY', 'the existing member handoff is genuinely stored');
  const previous = h.home.ctx.identity.relay.latestHandoff(h.mouse);
  await direct(h, h.home, 'h1', 'COVERED-AT-FORK-START');
  await h.reply('h1');
  const manager = h.home.ctx.manager, config = manager.get('h1'), runtime = manager.runtime('h1');
  const before = h.home.ctx.store.msg.all.all('dm-h1').find(row => row.content === 'COVERED-AT-FORK-START');
  persistUser(runtime, 'covered-at-fork', 'COVERED-AT-FORK-START');
  const heldWrites = [];
  let delayedWrite;
  if (holdOriginal) {
    delayedWrite = t.mock.method(runtime.runner, 'write', (...args) => heldWrites.push(args));
    assert.equal((await h.home.call('POST', '/api/agent/h1/chat', { message: 'STARTED-BUT-NOT-WRITTEN' })).status, 200);
    await untilDone(() => heldWrites.length > 0, 'the runtime has started the original but the write is held');
    assert.ok(!h.prompts.some(row => row.id === 'h1' && row.text.includes('STARTED-BUT-NOT-WRITTEN')));
  }
  const spawn = manager.deps.spawn, prompts = [];
  let fork;
  manager.deps.spawn = (command, args, options) => {
    if (!args.includes('--fork')) return spawn(command, args, options);
    fork = createFakeProcess({ input: 'json', onKill(proc) { proc.closeNow(143, null, setImmediate); } });
    const source = args[args.indexOf('--fork') + 1], directory = args[args.indexOf('--session-dir') + 1];
    const sessionId = args[args.indexOf('--session-id') + 1], sessionFile = path.join(directory, `${sessionId}.jsonl`);
    fs.mkdirSync(directory, { recursive: true });
    fs.copyFileSync(source, sessionFile);
    fork.on('stdin-message', row => {
      if (row.type === 'get_state') queueMicrotask(() => fork.say(piRpc.getState({ sessionId, sessionFile })));
      if (row.type === 'prompt') {
        prompts.push(row);
        queueMicrotask(() => fork.say({ type: 'response', command: 'prompt', id: row.id, success: true }));
      }
    });
    return fork;
  };
  t.diagnostic('starting the manager-created fork');
  const plan = manager.startQuotaHandoff('h1', runtime);
  assert.ok(plan);
  await untilDone(() => prompts.length === 1, 'the fork has its real first prompt');
  if (holdOriginal) {
    delayedWrite.mock.restore();
    for (const args of heldWrites) runtime.runner.write(...args);
    await untilDone(() => h.prompts.some(row => row.id === 'h1' && row.text.includes('STARTED-BUT-NOT-WRITTEN')), 'the held original has reached the actual model input');
    await h.reply('h1');
    persistUser(runtime, 'started-but-not-written', 'STARTED-BUT-NOT-WRITTEN');
  }
  assert.deepEqual(h.home.ctx.identity.relay.latestHandoff(h.mouse), previous);
  t.diagnostic('fork has its first prompt; delivering another real DM');
  await direct(h, h.home, 'h1', 'DELIVERED-AFTER-FORK-START');
  await h.reply('h1');
  persistUser(runtime, 'after-fork', 'DELIVERED-AFTER-FORK-START');
  if (removeStoredSource) {
    assert.equal((await h.home.call('DELETE', `/api/mouse-bodies/${h.mouse}/${h.body.device}`)).status, 200);
    assert.equal(h.home.ctx.identity.relay.latestHandoff(h.mouse), null);
  }
  t.diagnostic('later DM completed; answering every product');
  const products = productsForWindow(config);
  for (let index = 0; index < products.length; index++) {
    await untilDone(() => prompts.length > index, 'the next product prompt arrived');
    const text = products[index].role === 'opening' ? 'PREWRITTEN-OPENING-SUMMARY' : workText('NOT-THE-OPENING');
    fork.say({ type: 'agent_start' });
    fork.say(piRpc.messageEnd(text, { stopReason: 'stop' }));
    fork.say(piRpc.agentSettled());
  }
  fork.closeNow(0, null, setImmediate);
  t.diagnostic('fork closed; waiting for quota-plan result');
  assert.equal(await plan.result, true);
  const record = await manager.takeHandoffPrewrite('h1', runtime);
  assert.ok(record);
  assert.deepEqual(h.home.ctx.identity.relay.latestHandoff(h.mouse), removeStoredSource ? null : previous,
    'private ready files are not published');
  t.diagnostic('ready record is private; committing products');
  const token = runtime.beginSessionChange(), now = Date.now();
  assert.ok(token);
  let result;
  try {
    result = await writeHandoffProducts(manager, config, runtime, { fsImpl: fs, now: () => now,
      appRoot: path.resolve(__dirname, '..'), startedAt: now, sessionFile: null, prewritten: record,
      deadline: now + 30000, sessionChangeToken: token, progress: () => {} });
  } finally { runtime.endSessionChange(token); }
  assert.equal(result.opening.prewritten, true);
  assert.equal(manager.useHandoffPrewrite('h1', record), true);
  await untilDone(() => h.home.ctx.identity.relay.latestHandoff(h.mouse)?.text === 'PREWRITTEN-OPENING-SUMMARY', 'commit publishes the real opening');
  assert.equal(h.home.ctx.identity.relay.latestHandoff(h.mouse).sinceId, before.id);
  assert.equal(JSON.parse(fs.readFileSync(`${result.opening.request.handoffPath}.relay.json`, 'utf8')).boundary.sinceId, before.id);
  t.diagnostic('committed opening is at home; carrying to the member');
  if (removeStoredSource) {
    for (const method of ['GET', 'POST']) {
      assert.equal((await h.home.call(method, '/api/agent/h1/relay-handoff', method === 'POST'
        ? { epoch: h.home.ctx.identity.relay.handoffState(h.mouse).epoch, sinceId: before.id, text: 'REMOVED-MUST-NOT-LAND' } : undefined,
        { token: h.body.key })).status, 403);
    }
    assert.equal((await h.home.call('POST', '/api/mouse-bodies', { mouse: h.mouse, device: h.body.device })).status, 200);
    await h.body.push();
  }
  await direct(h, h.body, 'b1', 'CURRENT-AFTER-PREWRITE');
  const context = await carried(h.body, 'b1');
  assert.match(context, /PREWRITTEN-OPENING-SUMMARY/);
  if (holdOriginal) assert.match(context, /STARTED-BUT-NOT-WRITTEN/);
  assert.match(context, /DELIVERED-AFTER-FORK-START/);
  assert.doesNotMatch(context, /COVERED-AT-FORK-START|NOT-THE-OPENING|CURRENT-AFTER-PREWRITE|PREVIOUS-BODY-SUMMARY/);
  await h.reply('b1');
});
