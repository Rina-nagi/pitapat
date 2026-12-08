'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { columns, currentSessionFile, fixture, fs, normalCommandTimeoutMs, path, state, washDirectories } = require('./acp-handoff-fixture.cjs');

test('companion ACP wash writes the opening, then the memory entries in the foreground', async t => {
  const r = fixture(t);
  r.manager.updateConfig('switcher', { ...r.cfg, compactKind: 'companion' }, false);
  await r.warm();
  assert.equal((await r.wash()).status, 'done');
  assert.equal(r.handoffs().length, 2);
  assert.match(r.handoffs()[0], /mousecrew-compact-companion/);
  assert.doesNotMatch(r.handoffs()[0], /mousecrew-memory-entries/);
  assert.match(r.handoffs()[1], /mousecrew-memory-entries/);
  const entries = path.join(washDirectories(r.work, 'switcher').handoff, 'entries');
  const files = fs.readdirSync(entries);
  assert.equal(files.length, 1);
  assert.ok(fs.readFileSync(path.join(entries, files[0]), 'utf8').includes(r.marker));
});

test('companion ACP wash reports entries it could not write and still finishes on the opening', async t => {
  const r = fixture(t);
  r.manager.updateConfig('switcher', { ...r.cfg, compactKind: 'companion' }, false);
  r.configure({ entriesHandoffMode: 'no_file' });
  await r.warm();
  assert.equal((await r.wash()).status, 'done');
  assert.equal(r.handoffs().length, 3, 'the opening, the entries and the one rewrite request');
  assert.match(r.handoffs()[1], /mousecrew-memory-entries/);
  assert.match(r.handoffs()[2], /重写一份，存到：.*[\\/]entries[\\/]/);
  assert.ok(fs.readFileSync(r.rt.currentOpeningHandoffFile(), 'utf8').includes(r.marker));
  assert.ok(r.warnings().some(row => /^前台交接产物没写成：entries code=/.test(row.text)),
    r.warnings().map(row => row.text).join('\n'));
});

test('companion ACP wash with the memory library off writes only the opening', async t => {
  const r = fixture(t);
  r.manager.updateConfig('switcher', { ...r.cfg, compactKind: 'companion', memory: { library: false, recall: true } }, false);
  await r.warm();
  assert.equal((await r.wash()).status, 'done');
  assert.equal(r.handoffs().length, 1);
  assert.doesNotMatch(r.handoffs()[0], /mousecrew-memory-entries/);
  assert.equal(fs.existsSync(path.join(washDirectories(r.work, 'switcher').handoff, 'entries')), false);
});

for (const column of columns) {
  test(`表一 手点换窗，Kiro窗口 × ${column}`, async t => {
    const r = await state(t, column), segmentStart = r.events.length;
    const result = await r.wash();
    if (column === '一轮在跑' || column === '停窗里') assert.equal(result.status, 'busy');
    else if (column === 'Kiro没登录停着') {
      assert.deepEqual([result.status, result.reason], ['fallback', 'failed']); assert.equal(r.handoffs().length, 0);
    } else if (column === '老会话没内容') assert.equal(result.status, 'plain');
    else {
      assert.equal(result.status, 'done');
      if (column === '带着没递出去的开场交接') {
        const prompt = r.requests().find(row => row.value.params.prompt[0].text.includes('存到')).value.params.prompt[0].text;
        assert.ok(prompt.includes(r.marker));
      }
      const file = r.rt.currentOpeningHandoffFile();
      assert.ok(fs.readFileSync(file, 'utf8').includes(r.marker));
      const boundary = r.events.slice(segmentStart).find(row => Number.isSafeInteger(row.sessionNumber));
      assert.equal(boundary.reason, 'wash');
      const { applyAgentEvent } = await import('../desktop/renderer/src/messages.js');
      const room = applyAgentEvent({ messages: [] }, { ...boundary, type: 'session' });
      assert.equal(room.messages.at(-1).text, `#${boundary.sessionNumber} · 洗脸完成`);
      assert.deepEqual(r.washes.map(row => row.phase), ['start', 'done']);
      assert.equal(r.warnings().some(row => row.text.includes('完整记录找不到')), false);
      await r.rt.send('first-after-wash'); await r.rt.send('second-after-wash');
      const wire = r.requests().slice(-2).map(row => row.value.params.prompt[0].text);
      assert.ok(wire[0].includes(r.marker)); assert.equal(wire[1], 'second-after-wash');
      assert.equal(fs.existsSync(file), true);
    }
    if (r.holding) await r.finishHeld();
  });
}

for (const target of ['claude', 'pi']) for (const column of columns) {
  test(`表一 手点换脑子，Kiro→${target} × ${column}`, async t => {
    const r = await state(t, column);
    const mechanical = ['停窗里', 'Kiro没登录停着'].includes(column);
    const before = Date.now(), result = await r.switchTo(target, { timeoutMs: mechanical ? 4000 : normalCommandTimeoutMs(4000) });
    if (column === '一轮在跑') {
      assert.deepEqual([result.status, result.reason], [409, 'agent_busy']); await r.finishHeld();
    } else if (column === '老会话没内容') assert.equal(result.carried, 'empty');
    else {
      assert.deepEqual([result.ok, result.carried, result.reason], [true, mechanical ? 'mechanical' : 'handoff',
        column === '停窗里' ? 'held' : column === 'Kiro没登录停着' ? 'failed' : null]);
      const file = currentSessionFile(fs, r.cfg, r.rt);
      assert.ok(file);
      if (column === '带着没递出去的开场交接') {
        const prompt = r.requests().find(row => row.value.params.prompt[0].text.includes('存到')).value.params.prompt[0].text;
        assert.ok(prompt.includes(r.marker));
      }
      const summary = fs.readFileSync(file, 'utf8');
      assert.ok(summary.includes(mechanical ? '上一个模型没写成交接' : r.marker));
      if (mechanical) {
        assert.ok(summary.includes(`原因：${result.reason}`));
        assert.equal(r.handoffs().length, 0);
      }
      if (column === 'Kiro没登录停着') assert.ok(Date.now() - before < 1500, 'not the 4-second handoff deadline');
      assert.equal(JSON.parse(fs.readFileSync(path.join(r.dir, 'agents.json'), 'utf8')).agents[0].runner, target);
    }
  });
}

