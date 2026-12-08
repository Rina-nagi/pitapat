'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture, until } = require('./acp-handoff-fixture.cjs');
const createModelFailure = require('../src/lib/model-failure');
const measuredError = require('./fixtures/acp-error-response.json');

for (const [label, response, expected] of [
  ['真回包骨架的字符串原因', measuredError, `Internal error（Kiro 报的原因：${measuredError.data}）`],
  ['只有错误码', { code: -32603, message: 'Internal error' }, 'Internal error（错误码 -32603）'],
  ['只有 message 照旧', { message: 'Fixture message only' }, 'Fixture message only'],
  ['对象原因按键名递归遮盖', { code: -32603, message: 'Internal error', data: {
    reason: 'image rejected', api_key: 'private-api', nested: [{ accessToken: 'private-token', detail: 'kept' }],
  } }, 'Internal error（Kiro 报的原因：{"reason":"image rejected","api_key":"…","nested":[{"accessToken":"…","detail":"kept"}]}）'],
]) test(`ACP错误生产链：${label}进入窗口错误、turn-end和私聊报告`, async t => {
  const r = fixture(t);
  await r.warm();
  r.configure({ promptResponseError: response });
  const reports = [], logs = [];
  const reporter = createModelFailure({ manager: r.manager, report: (_id, text) => reports.push(text) });
  r.manager.on('log', row => logs.push(row));
  t.after(() => reporter.stop());
  await assert.rejects(r.rt.send('read the attached fixture image', { source: 'dm' }), error => {
    assert.equal(error.message, expected, '窗口错误必须带原因');
    return true;
  });
  await until(() => reports.length);
  assert.equal(logs.find(row => row.kind === 'turn-end').message, expected);
  assert.ok(r.logs().some(row => row.kind === 'turn-end' && row.text.includes(` · ${expected}`)));
  assert.ok(reports[0].includes(expected.slice(0, 240)), reports[0]);
  assert.equal(reports.length, 1);
  assert.equal(r.rt.state, 'idle');
});

test('ACP错误生产链：换行压平、长原因截断', async t => {
  const r = fixture(t);
  await r.warm();
  r.configure({ promptResponseError: { message: 'Internal\nerror', data: `reason\r\n${'长'.repeat(3000)}` } });
  const reports = [];
  const reporter = createModelFailure({ manager: r.manager, report: (_id, text) => reports.push(text) });
  t.after(() => reporter.stop());
  let message;
  await assert.rejects(r.rt.send('long error'), error => {
    message = error.message;
    assert.match(message, /^Internal error（Kiro 报的原因：reason 长/);
    assert.equal(/[\r\n\u2028\u2029]/.test(message), false);
    assert.match(message, /…\(truncated\)$/);
    assert.ok(Array.from(message).length < 2050);
    return true;
  });
  await until(() => reports.length);
  assert.ok(reports[0].includes(message.slice(0, 240)));
});
