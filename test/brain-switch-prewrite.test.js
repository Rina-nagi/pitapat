'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const washDirectories = require('../kit/core/wash-dirs/washDirectories');
const { open } = require('../src/db');
const readChatTail = require('../src/lib/chat-tail');
const { fixture, until, isOpeningRow } = require('./brain-switch-fixture.cjs');

test('a stopped Claude window without autowash supplies its quota prewrite to a manual switch', async t => {
  const f = fixture(t);
  const reports = [];
  const quota = require('../src/lib/quota-hold')({ manager: f.manager, report: (...args) => reports.push(args) });
  const cfg = f.manager.get('switcher');
  assert.notEqual(cfg.autoWash?.enabled, true);
  await f.runtime.send('working session');
  const busy = f.runtime.send('BUSY').catch(error => error);
  await until(() => f.received().some(row => row.text === 'BUSY'), f.diagnostic);
  assert.equal(quota.holdAtLine(cfg, { provider: 'claude' }, [{ minutes: 300, usedPercent: 95,
    resetsAt: new Date(Date.now() + 60_000).toISOString() }], 95), true);
  assert.ok(await busy instanceof Error);
  assert.equal(f.runtime.proc, null);
  const result = await f.service.switchManual('switcher', f.target);
  assert.deepEqual([result.carried, result.reason], ['prewrite', null]);
  assert.ok(f.summary().includes(f.marker));
  assert.match(reports[0]?.[1] || '', /95% 的线，交接已写好/);
  assert.equal(f.manager.runtime('switcher').humanReviewHeld(), false);
});

function spentQuota(t, account) {
  const QuotaStore = require('../src/lib/QuotaStore');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'mousecrew-prewrite-quota-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new QuotaStore(dir);
  store.record({ provider: 'claude', account, windows: [
    { minutes: 10080, usedPercent: 100, resetsAt: new Date(Date.now() + 86_400_000).toISOString() }] });
  return store;
}

for (const runner of ['claude', 'pi']) {
  for (const state of ['idle', 'sleeping', 'held', ...(runner === 'claude' ? ['spent'] : [])]) {
    test(`${runner}: ready prewrite is committed and used without foreground work (${state})`, async t => {
      const f = fixture(t, { runner, prewrite: true,
        ...(state === 'spent' ? { quotaStore: spentQuota(t, 'old-claude-home') } : {}) });
      await f.runtime.send('warm-up');
      await until(() => f.manager.readyHandoffPrewrite('switcher', f.runtime), f.diagnostic);
      if (state === 'sleeping') f.runtime.stop();
      if (state === 'held') f.runtime.holdForHumanReview({ reason: 'quota' });
      const foreground = f.received().filter(row => row.phase === 'foreground').length;
      const result = await f.service.switchManual('switcher', f.target);
      assert.deepEqual([result.carried, result.reason], ['prewrite', null]);
      assert.ok(f.summary().includes(f.marker));
      assert.equal(f.received().filter(row => row.phase === 'foreground').length, foreground);
      assert.equal(await f.manager.takeHandoffPrewrite('switcher', f.manager.runtime('switcher')), null);
      const current = f.manager.runtime('switcher');
      const handoffFile = current.currentOpeningHandoffFile();
      assert.ok(handoffFile);
      assert.ok(fs.readFileSync(handoffFile, 'utf8').includes(f.marker));
    });
  }
}

for (const [runner, reason] of [['pi', 'cybersecurity'], ['claude', 'quota']]) {
  test(`${runner}: ready prewrite and two held ${reason} waiters are consumed together exactly once`, async t => {
    const f = fixture(t, { runner, prewrite: true });
    await f.runtime.send('warm-up');
    await until(() => f.manager.readyHandoffPrewrite('switcher', f.runtime), f.diagnostic);
    f.runtime.holdForHumanReview({ reason });
    const starts = [];
    const settlements = [];
    const first = f.runtime.send('prewrite-first', { source: 'group', onStart: id => starts.push(id) })
      .then(result => { settlements.push('first'); return result; });
    const second = f.runtime.send('prewrite-second', { source: 'group', onStart: id => starts.push(id) })
      .then(result => { settlements.push('second'); return result; });
    const queued = [...f.runtime.queue];
    assert.equal(queued.length, 2);
    const commit = t.mock.method(f.manager, 'commitHandoffPrewrite');
    const used = t.mock.method(f.manager, 'useHandoffPrewrite');
    const result = await f.service.switchManual('switcher', f.target);
    assert.deepEqual([result.carried, result.reason], ['prewrite', null]);
    assert.ok(f.summary().includes(f.marker));
    assert.equal(commit.mock.callCount(), 1);
    assert.equal(used.mock.callCount(), 1);
    const next = f.manager.runtime('switcher');
    for (const job of queued) assert.ok(next.queue.includes(job) || next.currentJob === job);
    assert.equal((await first).text, 'prewrite-first');
    assert.equal((await second).text, 'prewrite-second');
    assert.deepEqual(settlements, ['first', 'second']);
    assert.deepEqual(starts, [next.localSessionId, next.localSessionId]);
    const foreground = f.received().filter(row => row.phase === 'foreground');
    assert.deepEqual(foreground.filter(row => !isOpeningRow(row)).map(row => [row.runner, row.text]),
      [[runner, 'warm-up'], [f.target.runner, 'prewrite-first'], [f.target.runner, 'prewrite-second']]);
    const opening = foreground.findIndex(isOpeningRow);
    if (opening !== -1) {
      assert.ok(opening > foreground.findIndex(row => row.text === 'prewrite-second'),
        '开窗提醒是异步发的，但不能插到排队的消息前面');
    }
    const consumed = commit.mock.calls[0].arguments[1];
    assert.equal(used.mock.calls[0].arguments[1], consumed);
    assert.equal(fs.existsSync(consumed.root), false);
  });
}

for (const held of [false, true]) {
  test(`running prewrite ${held ? 'is not awaited under hold' : 'shares the overall deadline'}`, async t => {
    const f = fixture(t, { prewrite: true, mode: 'timeout' });
    await f.runtime.send('warm-up');
    await until(() => f.received().some(row => row.phase === 'prewrite'), f.diagnostic);
    if (held) f.runtime.holdForHumanReview({ reason: 'quota' });
    const started = Date.now();
    const result = await f.service.switchManual('switcher', f.target, { timeoutMs: 1100 });
    assert.deepEqual([result.carried, result.reason], ['mechanical', held ? 'held' : 'timeout']);
    if (held) assert.ok(Date.now() - started < 1000, 'held prewrite does not wait for the deadline');
    assert.equal(f.received().filter(row => row.phase === 'foreground').length, 1);
    assert.equal(f.events.some(event => event.washFailure), false);
  });
}

test('换到另一个号用上了预写：落下来的交接文件头不带老号路径，同号预写照旧带', async t => {
  for (const crossed of [true, false]) {
    const f = fixture(t, { prewrite: true, compactKind: 'work-companion', accounts: crossed });
    await f.runtime.send('warm-up');
    await until(() => f.manager.readyHandoffPrewrite('switcher', f.runtime), f.diagnostic);
    const target = crossed ? { runner: 'claude', claudeHome: f.accountB } : f.target;
    const result = await f.service.switchManual('switcher', target);
    assert.deepEqual([result.carried, result.crossedAccount], ['prewrite', crossed]);
    const opened = fs.readFileSync(f.manager.runtime('switcher').currentOpeningHandoffFile(), 'utf8');
    assert.ok(opened.includes(f.marker));
    assert.match(opened, /^> 会话 /, '文件头还在');
    assert.equal(opened.includes(f.oldFile), !crossed, crossed ? '跨号那份不该写老号路径' : '同号那份照旧写');
  }
});

test('跨号用预写、交接文件头改写失败：新窗拿到机械摘要，老号路径不进新窗，那份原件也不留在盘上', async t => {
  const failing = {
    ...fs,
    renameSync: (from, to) => {
      if (typeof from === 'string' && from.endsWith('.header')) {
        const error = new Error('injected EACCES');
        error.code = 'EACCES';
        throw error;
      }
      return fs.renameSync(from, to);
    },
  };
  const f = fixture(t, { prewrite: true, compactKind: 'work-companion', accounts: true, serviceDeps: { fs: failing } });
  await f.runtime.send('warm-up');
  await until(() => f.manager.readyHandoffPrewrite('switcher', f.runtime));
  const result = await f.service.switchManual('switcher', { runner: 'claude', claudeHome: f.accountB });
  assert.deepEqual([result.ok, result.carried, result.reason], [true, 'mechanical', 'failed']);
  const summary = f.summary();
  assert.ok(summary.includes('上一个模型没写成交接'), summary);
  assert.equal(summary.includes(f.accountA), false, '新窗的摘要里不该出现老号目录');
  const dir = washDirectories(f.dir, 'switcher').handoff;
  const left = fs.existsSync(dir) ? fs.readdirSync(dir)
    .map(name => path.join(dir, name))
    .filter(file => fs.statSync(file).isFile() && fs.readFileSync(file, 'utf8').includes(f.oldFile)) : [];
  assert.deepEqual(left, [], '留着老号记录路径的原件不该留在交接目录里');
});

// More happens in the old session after the prewrite than a plain wash carries: a claude tool
// call whose result is about 25k tokens (the shape a real session file records), or a pi message
// as long (the pi reader measures it the same way).
function outgrowPrewrite(f, runner) {
  const rows = fs.readFileSync(f.oldFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const call = crypto.randomUUID();
  const appended = runner === 'pi'
    ? [{ type: 'message', id: `${call}-message`, parentId: rows.at(-1).id,
      message: { role: 'user', content: 'x'.repeat(100_000) } }]
    : [{ type: 'assistant', uuid: `${call}-use`, parentUuid: rows.at(-1).uuid, message: { id: `${call}-message`,
      role: 'assistant', content: [{ type: 'tool_use', id: call, name: 'Bash', input: { command: 'cat big.log' } }] } },
    { type: 'user', uuid: `${call}-result`, parentUuid: `${call}-use`, message: { role: 'user',
      content: [{ type: 'tool_result', tool_use_id: call, content: 'x'.repeat(100_000), is_error: false }] } }];
  fs.appendFileSync(f.oldFile, appended.map(row => `${JSON.stringify(row)}\n`).join(''));
}

function logLines(f) {
  const lines = [];
  f.manager.on('log', row => { if (row.kind === 'log') lines.push(row.message); });
  return lines;
}

for (const runner of ['claude', 'pi']) {
  test(`${runner}: a switch does not use a prewrite the session has outgrown since; the old brain writes now`, async t => {
    const f = fixture(t, { runner, prewrite: true });
    const logs = logLines(f);
    await f.runtime.send('warm-up');
    await until(() => f.manager.readyHandoffPrewrite('switcher', f.runtime), f.diagnostic);
    const foreground = f.received().filter(row => row.phase === 'foreground').length;
    outgrowPrewrite(f, runner);
    const result = await f.service.switchManual('switcher', f.target);
    assert.deepEqual([result.carried, result.reason], ['handoff', null]);
    assert.equal(f.received().filter(row => row.phase === 'foreground').length, foreground + 1,
      'the old brain is asked for the handoff now');
    assert.ok(logs.some(line => /交接预写已作废：预写之后的原话约 \d+ tokens，超过普通换窗带的 20000/.test(line)),
      logs.join('\n'));
  });
}

test('claude with its quota spent: a switch drops the outgrown prewrite and falls back to the mechanical summary', async t => {
  const f = fixture(t, { prewrite: true, quotaStore: spentQuota(t, 'old-claude-home') });
  const logs = logLines(f);
  await f.runtime.send('warm-up');
  await until(() => f.manager.readyHandoffPrewrite('switcher', f.runtime), f.diagnostic);
  const foreground = f.received().filter(row => row.phase === 'foreground').length;
  outgrowPrewrite(f, 'claude');
  const result = await f.service.switchManual('switcher', f.target);
  assert.deepEqual([result.carried, result.reason], ['mechanical', 'quota']);
  assert.equal(f.received().filter(row => row.phase === 'foreground').length, foreground,
    'a brain with no quota left is not asked to write');
  assert.match(f.summary(), /上一个模型没写成交接（原因：quota）/);
  assert.equal(f.summary().includes(f.marker), false, 'the outgrown prewrite is not carried');
  assert.ok(logs.some(line => /交接预写已作废：预写之后的原话约 \d+ tokens/.test(line)), logs.join('\n'));
});

test('an at-line quota hold does not reuse a prewrite the session has outgrown; it forks a fresh one', async t => {
  const f = fixture(t, { prewrite: true });
  const logs = logLines(f);
  const reports = [];
  const quota = require('../src/lib/quota-hold')({ manager: f.manager, report: (...args) => reports.push(args) });
  t.after(() => quota.stop());
  await f.runtime.send('warm-up');
  await until(() => f.manager.readyHandoffPrewrite('switcher', f.runtime), f.diagnostic);
  const forks = () => f.received().filter(row => row.phase === 'prewrite').length;
  const forked = forks();
  outgrowPrewrite(f, 'claude');
  assert.equal(quota.holdAtLine(f.manager.get('switcher'), { provider: 'claude' }, [{ minutes: 300, usedPercent: 95,
    resetsAt: new Date(Date.now() + 60_000).toISOString() }], 95), true);
  await until(() => reports.length, f.diagnostic);
  assert.match(reports[0][1], /95% 的线，交接已写好/);
  assert.ok(forks() > forked, 'a fresh prewrite is forked for the hold');
  assert.ok(logs.some(line => /交接预写已作废：预写之后的原话约 \d+ tokens/.test(line)), logs.join('\n'));
});

test('a switch that uses the prewrite carries only the words said after it, under a header saying they are newer', async t => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-prewrite-tail-store-'));
  const store = open(path.join(storeDir, 'db.sqlite'));
  t.after(() => { store.close(); fs.rmSync(storeDir, { recursive: true, force: true }); });
  const f = fixture(t, { prewrite: true, store });
  const say = (content, at) => store.msg.insert.run('dm-switcher', 'user', content, new Date(at).toISOString(),
    JSON.stringify({ localSessionId: f.runtime.localSessionId }));
  const before = `预写之前说的-${crypto.randomUUID()}`;
  const after = `预写之后说的-${crypto.randomUUID()}`;
  say(before, Date.now() - 60_000);
  await f.runtime.send('warm-up');
  await until(() => f.manager.readyHandoffPrewrite('switcher', f.runtime), f.diagnostic);
  say(after, Date.now());
  const result = await f.service.switchManual('switcher', f.target);
  assert.deepEqual([result.carried, result.reason], ['prewrite', null]);
  const summary = f.summary();
  assert.ok(summary.indexOf(f.marker) >= 0, 'the prewritten handoff comes first');
  assert.ok(summary.indexOf(`她：${after}`) > summary.indexOf(f.marker), 'the words after the prewrite follow it');
  assert.match(summary, /— 上面的交接是照 \d{4}-\d\d-\d\d \d\d:\d\d 那一刻的会话预先写好的；下面是那之后说的原话，比交接新/);
  assert.equal(summary.includes(readChatTail.HEADER), false);
  assert.equal(summary.includes(before), false, 'what was said before the prewrite is not carried again');
});
