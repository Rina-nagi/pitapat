'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { columns, fs, path, state } = require('./acp-handoff-fixture.cjs');

for (const source of ['claude', 'pi']) for (const column of columns.slice(0, 6).filter(column => column !== 'Kiro没登录停着')) {
  test(`表一 手点换脑子，${source}→Kiro × ${column}`, async t => {
    const r = await state(t, column, source);
    const queued = column === '停窗里' ? r.rt.send('waiting-before-target') : null;
    queued?.catch(() => {});
    const result = await r.switchTo('acp');
    if (column === '一轮在跑') {
      assert.equal(result.status, 409); await r.finishHeld();
    } else if (column === '老会话没内容') {
      assert.equal(result.carried, 'empty'); assert.equal(r.rt.currentOpeningHandoffFile(), null);
    } else {
      const held = column === '停窗里';
      assert.deepEqual([result.carried, result.reason], [held ? 'mechanical' : 'handoff', held ? 'held' : null]);
      const file = r.rt.currentOpeningHandoffFile();
      assert.equal(r.entry().sessionMessages, 0);
      const summary = fs.readFileSync(file, 'utf8');
      assert.ok(summary.includes(held ? '上一个模型没写成交接' : r.marker));
      if (held) assert.ok(summary.includes('原因：held'));
      assert.equal(r.saved().contextTokens, null);
      assert.equal(r.saved().contextWindow, null);
      const first = held ? 'waiting-before-target' : 'my-own-title';
      if (held) await queued;
      else await r.rt.send(first);
      await r.rt.send('my-second-message');
      const sent = r.requests().map(row => row.value.params.prompt[0].text);
      assert.equal(sent[0], `${summary}\n\n— 以上是上一份交接 —\n\n${first}`);
      if (held) assert.equal(sent[1], fs.readFileSync(path.join(__dirname, '..', 'kit', 'seat', 'opening-no-handoff.md'), 'utf8'));
      // The fake echoes its prompt: echoing the App-headed opening reads as a fabricated
      // bracket header, so the very next prompt carries the reminder ahead of the message.
      const fabricatedReminder = '【App 的提醒，不是她说的话】上一轮你回复开头那段（「【App 的提醒，不是她说的话】你刚换了号 / 脑子，没带交接。先看你的线、手上」）是你自己写的，不是收到的消息；收到的消息只有 App 真递进来的那些，照现场核过的状态办。';
      assert.equal(sent[held ? 2 : 1], held ? `${fabricatedReminder}\n\nmy-second-message` : 'my-second-message');
      assert.equal(r.entry().title, first);
      assert.equal(fs.existsSync(file), true);
    }
  });
}
