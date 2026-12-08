'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { allow, errno, fs, openingState, restrict } = require('./acp-handoff-fixture.cjs');

test('表二 她点停cancelled × C：算说完一轮、进程重起也不垫', async t => {
  const r = await openingState(t, 'C');
  assert.equal(r.rt.abort().ok, true);
  assert.equal((await r.holding).interrupted, true);
  await r.rt._sessionLedger.flush();
  assert.equal(r.entry().sessionMessages, 1);
  await r.stop(); await r.rt.send('after-cancelled');
  assert.equal(r.requests().at(-1).value.params.prompt[0].text, 'after-cancelled');
});

for (const column of ['A', 'B']) for (const cause of ['chmod000', 'deleted', 'directory']) {
  test(`表二 开场交接文件读不到 × ${column} / 原生${cause}`, async t => {
    const r = await openingState(t, column), file = r.rt.currentOpeningHandoffFile();
    const code = cause === 'chmod000' ? errno('EACCES') : cause === 'deleted' ? 'ENOENT' : 'EISDIR';
    if (cause === 'chmod000') restrict(file, 0);
    else { fs.unlinkSync(file); if (cause === 'directory') fs.mkdirSync(file); }
    try {
      assert.throws(() => fs.readFileSync(file, 'utf8'), error => error.code === code);
      await r.rt.send('my-message-without-handoff');
      assert.equal(r.requests().at(-1).value.params.prompt[0].text, 'my-message-without-handoff');
      const warnings = r.flows.filter(row => row.text === '上一个会话的交接读不到了');
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].text.includes(file), false);
      assert.equal(warnings[0].text.includes(code), false);
      assert.ok(r.logs().some(row => row.text.includes(`Kiro opening handoff: ${code}`)));
    } finally {
      if (cause === 'chmod000') allow(file, 0o600);
    }
  });
}

for (const column of ['A', 'B', 'C', 'D']) {
  test(`表二 后台正常重启新Manager读回 × ${column}`, async t => {
    const r = await openingState(t, column), file = r.rt.currentOpeningHandoffFile();
    await r.reopen();
    assert.equal(r.rt.currentOpeningHandoffFile(), file);
    await r.rt.send('after-manager-restart');
    assert.equal(r.requests().at(-1).value.params.prompt[0].text.includes(r.marker), column !== 'D');
  });
}

