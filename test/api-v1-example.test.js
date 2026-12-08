'use strict';

// docs/api-v1/example.js 对隔离起的后台真跑一遍：例子过时了（口子、事件、续传规则变了）这里红。
const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: immediate } = require('node:timers/promises');
const { bootV1, openFeed, installSpawn, windows, feed } = require('./api-v1-fixture.cjs');
const { rig } = require('./phone-webhook-fixture.cjs');
const { TOKEN } = require('./routes-helpers.cjs');
const example = require('../docs/api-v1/example.js');

async function until(check, label, end = Date.now() + 10000) {
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`等不到 ${label}`);
    await immediate();
  }
}

async function waitEvent(stream, match, label, end) {
  while (Date.now() < end) {
    const event = await Promise.race([stream.next(), new Promise(resolve => setTimeout(resolve, 200, null))]);
    if (event && match(event)) return event;
  }
  throw new Error(`等不到 ${label}`);
}

async function startExample(t, options) {
  const h = await bootV1(t, windows(t, ['claude-win']));
  const spawned = installSpawn(h);
  const watch = await openFeed(t, h.base, '/api/agents/events', TOKEN);
  t.after(() => watch.cancel());
  const code = (await h.call('POST', '/api/phone/codes', {})).body.code;
  const logs = [];
  const running = example.run({ base: h.base, code, windowId: 'claude-win', message: '你好', log: line => logs.push(line), ...options });
  return { h, spawned, watch, logs, running };
}

test('最小例子：拿钥匙、连流、发一句、收到回复、等你点一次允许、断开再从编号续上', { timeout: 60000 }, async t => {
  const end = Date.now() + 50000;
  const asked = [];
  const { h, spawned, watch, logs, running } = await startExample(t, { decide: async approval => { asked.push(approval.requestId); return 'allow'; } });

  const proc = await until(() => spawned.at(-1), '例子发的那一句起窗口进程', end);
  const rt = h.ctx.manager.runtime('claude-win');
  feed(rt, { type: 'system', subtype: 'init', session_id: 'example-session' });
  feed(rt, { type: 'assistant', message: { content: [{ type: 'text', text: '收到你好' }] } });
  feed(rt, { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'example-tool', name: 'Bash', input: { command: 'echo hi' } }] } });
  feed(rt, {
    type: 'control_request', request_id: 'example-req',
    request: { subtype: 'can_use_tool', tool_name: 'Bash', display_name: 'Run shell command', input: { command: 'echo hi' } },
  });
  const resolved = await waitEvent(watch, event => event.type === 'approval:resolved' && event.requestId === 'example-req', '例子发的决定', end);
  feed(rt, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'example-tool', content: 'hi' }] } });
  feed(rt, { type: 'result', subtype: 'success', result: '做完了', session_id: 'example-session', total_cost_usd: 0 });

  const result = await running;
  assert.ok(proc, '发一句真起了窗口进程');
  assert.equal((await h.call('GET', '/api/v1/agents/status', undefined, { token: result.token })).status, 200, '换到的钥匙能用');
  assert.deepEqual([result.hello.type, result.hello.reset], ['hello', true], '头一回连是整份开始');
  assert.match(result.text, /收到你好/, '流里收到了回复正文');
  assert.deepEqual(asked, ['example-req'], '等确认时问了用户一次，问的是后台发的那一条');
  assert.equal(resolved.decision, 'allow', '后台收到的是用户给的决定');
  const [resume] = result.resumes;
  assert.deepEqual([resume.hello.reset, resume.hello.server], [false, result.hello.server], '带 server、since 续上不算重置');
  const seqs = resume.replayed.map(event => event.seq);
  assert.equal(seqs[0], resume.since + 1, '从断开时的编号的下一条补起');
  assert.deepEqual(seqs, seqs.map((_, index) => resume.since + 1 + index), '编号连着，不缺不重');
  assert.ok(resume.replayed.some(event => event.type === 'approval:resolved' && event.requestId === 'example-req'), '断开期间的确认结果补回来了');
  assert.equal(result.reply.text, '做完了', '这一轮的回话是后台真发的');
  assert.equal(logs.length, 3);
});

test('最小例子：同一批来两张确认，断开前只处理了第一张，续上以后第二张照样问到', { timeout: 60000 }, async t => {
  const end = Date.now() + 50000;
  const asked = [];
  const { h, spawned, watch, running } = await startExample(t, { decide: async approval => { asked.push(approval.requestId); return 'allow'; } });
  await until(() => spawned.at(-1), '例子发的那一句起窗口进程', end);
  const rt = h.ctx.manager.runtime('claude-win');
  feed(rt, { type: 'system', subtype: 'init', session_id: 'pair-session' });
  for (const id of ['first', 'second']) {
    feed(rt, { type: 'assistant', message: { content: [{ type: 'tool_use', id: `tool-${id}`, name: 'Bash', input: { command: `echo ${id}` } }] } });
  }
  for (const id of ['first', 'second']) {
    feed(rt, {
      type: 'control_request', request_id: `req-${id}`,
      request: { subtype: 'can_use_tool', tool_name: 'Bash', display_name: 'Run shell command', input: { command: `echo ${id}` } },
    });
  }
  for (const id of ['first', 'second']) {
    await waitEvent(watch, event => event.type === 'approval:resolved' && event.requestId === `req-${id}`, `例子对 req-${id} 发的决定`, end);
  }
  feed(rt, { type: 'result', subtype: 'success', result: '两样都做了', session_id: 'pair-session', total_cost_usd: 0 });
  const result = await running;
  assert.deepEqual(asked, ['req-first', 'req-second'], '两张都问了用户，按先后');
  assert.equal(result.reply.text, '两样都做了');
});

test('最小例子：这一轮没有要确认的，收到回话就结束，不问用户', { timeout: 60000 }, async t => {
  const end = Date.now() + 50000;
  const { h, spawned, running } = await startExample(t, { decide: async () => { throw new Error('没有要确认的却问了用户'); } });
  await until(() => spawned.at(-1), '例子发的那一句起窗口进程', end);
  const rt = h.ctx.manager.runtime('claude-win');
  feed(rt, { type: 'system', subtype: 'init', session_id: 'plain-session' });
  feed(rt, { type: 'assistant', message: { content: [{ type: 'text', text: '直接回你' }] } });
  feed(rt, { type: 'result', subtype: 'success', result: '直接回你', session_id: 'plain-session', total_cost_usd: 0 });
  const result = await running;
  assert.deepEqual([result.approvals.length, result.resumes.length], [0, 0]);
  assert.equal(result.reply.text, '直接回你');
});

test('最小例子：实时流开不起来，等事件的那一步报错结束，不干等', { timeout: 60000 }, async t => {
  const h = await bootV1(t, windows(t, ['claude-win']));
  const stream = example.openStream(h.base, 'not-a-key', { server: null, seq: -1 });
  await assert.rejects(stream.waitFor(() => true), /实时流 → 401/);
  await assert.rejects(stream.waitFor(() => true), /实时流 → 401/, '之后再等也是同一个错，不挂住');
});

test('最小例子的验签：对后台真发出去的那一条推送验得过，改一个字节、换时间戳都验不过', async t => {
  const calls = [];
  const r = rig(t, async (_url, options) => { calls.push(options); return new Response(null, { status: 204 }); });
  const phone = r.pair('自己的后台');
  const webhook = r.store.savePushWebhook(phone.phone.id, 'https://receiver.example/push');
  await r.push.notify('reply', 'main-window', '鼠名', '回你一句');
  await until(() => calls.length && r.push.webhooks.inflight.size === 0, '推送发出去');
  const { headers, body } = calls[0];
  const timestamp = headers['X-Mousecrew-Timestamp'], signature = headers['X-Mousecrew-Signature'];
  assert.equal(example.verifyWebhook(webhook.secret, timestamp, signature, body), true);
  assert.equal(example.verifyWebhook(webhook.secret, timestamp, signature, `${body} `), false);
  assert.equal(example.verifyWebhook(webhook.secret, String(Number(timestamp) + 1), signature, body), false);
  assert.equal(example.verifyWebhook(webhook.secret, timestamp, signature, body, Number(timestamp) + 301), false, '五分钟以前的不收');
  assert.equal(JSON.parse(body).phoneId, phone.phone.id);
});
