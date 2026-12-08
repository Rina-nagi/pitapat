'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const washDirectories = require('../kit/core/wash-dirs/washDirectories');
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

for (const runner of ['claude', 'pi']) {
  for (const state of ['idle', 'sleeping', 'held']) {
    test(`${runner}: ready prewrite is committed and used without foreground work (${state})`, async t => {
      const f = fixture(t, { runner, prewrite: true });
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
