'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { currentSessionFile, delay, fixture, fs, once, openingState, path, ready, rows, state, until } = require('./acp-handoff-fixture.cjs');

for (const column of ['A', 'B', 'C', 'D']) for (const action of ['换窗', '换走脑子']) {
  test(`表二 又叫${action} × ${column}`, async t => {
    const r = await openingState(t, column);
    const result = action === '换窗' ? await r.wash() : await r.switchTo('pi');
    if (column === 'C') {
      assert.equal(action === '换窗' ? result.status : result.status, action === '换窗' ? 'busy' : 409);
      await r.finishHeld();
    } else {
      assert.equal(action === '换窗' ? result.status : result.carried, action === '换窗' ? 'done' : 'handoff');
      if (['A', 'B'].includes(column)) {
        const prompt = r.requests().find(row => row.value.params.prompt[0].text.includes('存到')).value.params.prompt[0].text;
        assert.ok(prompt.includes(r.marker));
      }
      const file = action === '换窗' ? r.rt.currentOpeningHandoffFile() : currentSessionFile(fs, r.cfg, r.rt);
      assert.ok(fs.readFileSync(file, 'utf8').includes(r.marker));
    }
  });
}

for (const column of ['空闲、有内容', '一轮在跑', '停窗里', 'Kiro没登录停着']) {
  test(`表一 自动换窗到线，Kiro窗口 × ${column}`, async t => {
    const r = await state(t, column === '一轮在跑' ? '空闲、有内容' : column);
    if (column === '停窗里' || column === 'Kiro没登录停着') {
      r.enableAuto(1);
      await delay(20);
      assert.equal(r.washes.length, 0);
      assert.equal(r.handoffs().length, 0);
      return;
    }
    r.enableAuto(190000); r.configure({ percentage: 71.13, listDelayMs: 100 });
    r.manager.on('wash', event => { if (event.phase === 'start') r.configure({ percentage: 1.37 }); });
    if (column === '一轮在跑') {
      const delta = once(r.rt, 'delta'); r.holding = r.rt.send('hold'); await delta;
      await delay(20);
      assert.equal(r.washes.length, 0);
      await r.finishHeld();
    } else await r.rt.send('cross-the-safe-line');
    await until(() => r.entry().sessionMessages === 1 && r.washes.some(row => row.phase === 'done')
      && r.requests().some(row => row.value.params.prompt[0].text.includes(r.marker)), () => r.rt.status());
    assert.deepEqual(r.washes.map(row => row.phase), ['start', 'done']);
    const opening = r.requests().find(row => row.value.params.prompt[0].text.includes(r.marker));
    assert.ok(opening.value.params.prompt[0].text.includes('— 以上是上一份交接 —'));
    await r.rt.runner.context.reading;
    assert.equal(r.rt.status().context.tokens, 2740);
    assert.equal(r.cfg.autoWash.limit, 190000);
    await r.rt.send('after-auto-opening');
    await r.rt._sessionLedger.flush();
    assert.equal(r.saved().contextTokens, 2740);
    assert.equal(r.requests().at(-1).value.params.prompt[0].text, 'after-auto-opening');
    assert.equal(r.washes.filter(row => row.phase === 'done').length, 1);
  });
}

test('pi现成预写→Kiro：由原预写owner产出，开场带同一口令', async t => {
  const r = fixture(t, { runner: 'pi' }); r.enableAuto(150000); await r.warm();
  await until(() => r.manager.readyHandoffPrewrite('switcher', r.rt), () => r.logs());
  const result = await r.switchTo('acp');
  assert.deepEqual([result.carried, result.reason], ['prewrite', null]);
  assert.ok(fs.readFileSync(r.rt.currentOpeningHandoffFile(), 'utf8').includes(r.marker));
  assert.equal(rows(path.join(r.dir, 'legacy.jsonl')).filter(row => row.phase === 'foreground' && row.text.includes('存到')).length, 0);
  await r.rt.send('after-ready-prewrite');
  assert.ok(r.requests()[0].value.params.prompt[0].text.includes(r.marker));
});

for (const target of ['claude', 'pi']) {
  test(`Kiro启动阻塞攒着的话→${target}：不等限时、failed、旧Kiro零写请求`, async t => {
    const r = await state(t, 'Kiro没登录停着');
    const queued = r.rt.send('queued-before-login'); queued.catch(() => {});
    const before = Date.now(), result = await r.switchTo(target, { timeoutMs: 4000 });
    assert.deepEqual([result.carried, result.reason], ['mechanical', 'failed']);
    assert.ok(Date.now() - before < 1500);
    assert.equal(r.handoffs().length, 0);
    assert.equal((await queued).text, 'legacy-ok');
    const sent = rows(path.join(r.dir, 'legacy.jsonl')).map(row => row.text.trim());
    const opening = fs.readFileSync(path.join(__dirname, '..', 'kit', 'seat', 'opening-no-handoff.md'), 'utf8').trim();
    const queuedAt = sent.lastIndexOf('queued-before-login'), openingAt = sent.indexOf(opening);
    assert.ok(queuedAt !== -1 && (openingAt === -1 || openingAt > queuedAt)
      && sent.slice(queuedAt + 1).every(text => text === opening), '换脑子提醒是异步发的，可以晚到，但不能插到攒着的话前面');
  });
}

test('Kiro启动阻塞还攒着话手点换窗：照原准入busy、话不丢', async t => {
  const r = await state(t, 'Kiro没登录停着');
  const queued = r.rt.send('queued-before-manual-wash'); queued.catch(() => {});
  assert.equal((await r.wash()).status, 'busy');
  assert.equal(r.handoffs().length, 0);
  r.configure({ blocked: false }); await r.stop();
  r.rt.start();
  await queued;
  assert.equal(r.requests().at(-1).value.params.prompt[0].text, 'queued-before-manual-wash');
});

