'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { columns, fs, path, pending, readLatestHandoff, state, until, washDirectories } = require('./acp-handoff-fixture.cjs');

for (const column of columns) {
  test(`表一 手点换脑子，Kiro换型号 × ${column}`, async t => {
    const r = await state(t, column), session = r.rt.sessionId, opening = r.rt.currentOpeningHandoffFile();
    r.configure({ model: 'next-fixture-model', window: 318271 });
    const result = await r.service.switchManual('switcher', { runner: 'acp', acp: { ...r.acp, model: 'next-fixture-model' } });
    if (column === '一轮在跑') {
      assert.equal(result.status, 409); await r.finishHeld(); return;
    }
    assert.equal(result.carried, 'continued');
    assert.equal(r.handoffs().length, column === '带着没递出去的开场交接' ? 1 : 0);
    assert.equal(r.rt.sessionId, session);
    assert.equal(r.rt.currentOpeningHandoffFile(), opening);
    r.configure({ blocked: false });
    await r.rt.send('after-model-change');
    await until(() => r.rt.contextWindow === 318271);
    await r.stop();
    assert.equal(r.saved().contextWindow, 318271);
    assert.equal(r.saved().contextTokens, Math.floor(8.17 / 100 * 318271));
  });
}

test('readLatestHandoff读不到开场交接，只有真正的顶层md可见', async t => {
  const r = await pending(t), opening = r.rt.currentOpeningHandoffFile();
  const handoff = washDirectories(r.work, 'switcher').handoff;
  const latest = () => readLatestHandoff(fs, washDirectories, r.work, 'switcher', 0);
  assert.equal(latest(), r.marker);
  assert.equal(path.extname(opening), '.txt');
  assert.ok(opening.startsWith(path.join(handoff, 'opening') + path.sep));
  for (const name of fs.readdirSync(handoff).filter(name => name.endsWith('.md'))) {
    const file = path.join(handoff, name);
    if (file !== opening) fs.unlinkSync(file);
  }
  assert.equal(latest(), null);
  const real = path.join(handoff, 'true-handoff.md');
  fs.writeFileSync(real, 'TRUE-HANDOFF-ONLY');
  assert.equal(latest(), 'TRUE-HANDOFF-ONLY');
});

for (const column of ['空闲、有内容', '睡着', '停窗里', '带着没递出去的开场交接']) {
  test(`表一 换到Kiro那一下开场交接文件写不进 × ${column}`, async t => {
    const originalWrite = fs.writeFileSync;
    const r = column === '带着没递出去的开场交接' ? await pending(t) : await state(t, column, 'pi');
    const runner = r.cfg.runner, before = r.rt.listSessions().currentLocalSessionId;
    t.mock.method(fs, 'writeFileSync', (file, ...args) => {
      if (String(file).includes(`${path.sep}opening${path.sep}`)) throw Object.assign(new Error('fixture ENOSPC'), { code: 'ENOSPC' });
      return originalWrite(file, ...args);
    });
    const result = runner === 'acp' ? await r.wash() : await r.switchTo('acp');
    if (runner === 'acp') assert.deepEqual([result.status, result.reason], ['fallback', 'forge_failed']);
    else {
      assert.deepEqual([result.status, result.reason], [500, 'forge_failed']);
      assert.equal(r.cfg.runner, runner); assert.equal(r.rt.listSessions().currentLocalSessionId, before);
    }
  });
}
