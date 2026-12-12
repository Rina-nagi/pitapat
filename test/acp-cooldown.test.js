'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: realTimeout } = require('node:timers');
const { fixture, fs, path } = require('./acp-handoff-fixture.cjs');
const DmAttachments = require('../src/lib/dm-attachments');

async function until(check, what = 'ACP event did not arrive') {
  for (let n = 0; n < 500; n++) {
    if (check()) return;
    await new Promise(resolve => realTimeout(resolve, 10));
  }
  assert.fail(what);
}

function turn(runtime, text, opts) {
  const row = { outcome: null };
  row.promise = runtime.send(text, opts).then(result => { row.outcome = result; return result; }, error => {
    row.outcome = error; throw error;
  });
  row.promise.catch(() => {});
  return row;
}

const retries = (r, id = 'switcher') => r.flows.filter(flow => flow.agent === id && flow.kind === 'retry');
const prompts = (r, rt) => r.requests().filter(row => row.value.params.sessionId === rt.sessionId);

async function pair(t) {
  t.after(() => t.mock.timers.reset());
  const r = fixture(t);
  await r.warm();
  const control = path.join(r.dir, 'other-control.json');
  fs.copyFileSync(r.control, control);
  r.manager.add({ ...r.cfg, id: 'other', acp: { ...r.cfg.acp,
    env: { ...r.cfg.acp.env, ACP_FIXTURE_CONTROL: control } } });
  const other = r.manager.runtime('other');
  await other.send('warm-other');
  r.configure({ rateLimits: 1, rateLimitQuiet: true });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  return { r, other };
}

function hourMinute(value) {
  const at = new Date(value);
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
}

test('没回任何东西：等足5分钟，带图的原prompt原样重发', async t => {
  t.after(() => t.mock.timers.reset());
  const r = fixture(t);
  await r.warm();
  const attachments = new DmAttachments(r.work, r.cfg.id);
  const saved = attachments.save([{ name: 'dot.png', type: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aAo0AAAAASUVORK5CYII=' }]);
  const text = attachments.deliveryText('please inspect the attached image', saved.records, r.rt.runner.capabilities.directImages);
  assert.ok(text.includes(saved.records[0].path), 'Kiro receives its real attachment file prompt');
  const before = r.requests().length;
  r.configure({ rateLimits: 1, rateLimitQuiet: true });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const job = turn(r.rt, text, { source: 'dm', caller: 'dm', attachments: saved.images });
  await until(() => retries(r).length || job.outcome);
  assert.equal(retries(r)[0].text,
    `Kiro 限流了，多半是短时间用的点数太多。${hourMinute(Date.now() + 300000)} 自动再试。`);
  const original = r.requests()[before].value.params;
  t.mock.timers.tick(299999);
  assert.equal(r.requests().length, before + 1);
  t.mock.timers.tick(1);
  await job.promise;
  assert.deepEqual(r.requests()[before + 1].value.params, original);
  assert.ok(fs.readFileSync(saved.records[0].path).length > 0);
});

test('一家跨两窗：群消息和挂起通知都等；停A不清B的等待', async t => {
  const { r, other } = await pair(t);
  const a = turn(r.rt, 'limited A', { source: 'group' });
  await until(() => retries(r).length);
  const bBefore = prompts(r, other).length;
  const b = turn(other, 'group to B', { source: 'group', caller: 'group:bridge' });
  await until(() => retries(r, 'other').length || b.outcome);
  assert.equal(b.outcome, null);
  assert.equal(prompts(r, other).length, bBefore);
  assert.match(retries(r, 'other')[0].text, /\d{2}:\d{2} 自动再试。/);
  assert.equal(r.rt.abort().ok, true);
  await a.promise;
  const notice = turn(r.rt, 'order suspended notice', { source: 'background', caller: 'order:paused' });
  await until(() => retries(r).length === 2 || notice.outcome);
  assert.equal(notice.outcome, null);
  assert.equal(r.rt.abort().ok, true);
  await notice.promise;
  t.mock.timers.tick(299999);
  assert.equal(prompts(r, other).length, bBefore);
  t.mock.timers.tick(1);
  assert.equal((await b.promise).text, 'group to B');
});

for (const [source, caller] of [['dm', 'dm'], ['background', 'dm:home']]) {
  test(`${caller}亲手私聊照发，模型回话清冷却，B下一条群消息不等`, async t => {
    const { r, other } = await pair(t);
    const a = turn(r.rt, 'limited A', { source: 'group' });
    await until(() => retries(r).length);
    r.configure({ silentPrompt: true });
    const person = turn(other, 'person to B', { source, caller });
    await until(() => person.outcome || retries(r, 'other').length);
    assert.equal(retries(r, 'other').length, 0);
    assert.equal((await person.promise).text, 'person to B');
    const group = turn(other, 'B after model output', { source: 'group', caller: 'group:bridge' });
    await until(() => group.outcome || retries(r, 'other').length);
    assert.equal(retries(r, 'other').length, 0);
    assert.equal((await group.promise).text, 'B after model output');
    assert.equal(r.rt.abort().ok, true);
    await a.promise;
  });
}
