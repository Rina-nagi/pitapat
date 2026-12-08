'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { delay, openingState, pending, rows } = require('./acp-handoff-fixture.cjs');

for (const column of ['A', 'B', 'C', 'D']) {
  test(`表二 来了一句话 × ${column}`, async t => {
    const r = await openingState(t, column), count = r.requests().length;
    let settled = false;
    const next = r.rt.send('ordinary-next').then(result => { settled = true; return result; });
    if (column === 'C') {
      await delay(20);
      assert.equal(r.requests().length, count); assert.equal(settled, false);
      await r.finishHeld();
    }
    await next;
    const prompt = r.requests().at(-1).value.params.prompt[0].text;
    assert.equal(prompt.includes(r.marker), ['A', 'B'].includes(column));
    assert.equal(prompt.endsWith('ordinary-next'), true);
    if (['C', 'D'].includes(column)) assert.equal(prompt, 'ordinary-next');
  });
}

for (const column of ['B', 'C', 'D']) {
  test(`表二 进程被收 × ${column}`, async t => {
    const r = await openingState(t, column);
    await r.stop();
    if (r.holding) await r.holding.catch(() => {});
    await r.rt.send('after-process-collected');
    const prompt = r.requests().at(-1).value.params.prompt[0].text;
    assert.equal(prompt.includes(r.marker), column !== 'D');
    const loaded = rows(r.wire).filter(row => row.direction === 'in' && row.value.method === 'session/load');
    assert.ok(loaded.length > 0);
    await r.rt._sessionLedger.flush();
    assert.equal(r.entry().sessionMessages, column === 'D' ? 2 : 1);
  });
}

test('表二 那一轮出错failure × C：本进程只垫一次、重起再垫', async t => {
  const r = await pending(t); r.configure({ promptError: true });
  await assert.rejects(r.rt.send('first-failed'), /Fixture prompt failed/);
  const proc = r.rt.proc;
  await assert.rejects(r.rt.send('second-failed'), /Fixture prompt failed/);
  assert.equal(r.rt.proc, proc);
  assert.ok(r.requests()[0].value.params.prompt[0].text.includes(r.marker));
  assert.equal(r.requests()[1].value.params.prompt[0].text, 'second-failed');
  assert.equal(r.entry().sessionMessages, 0);
  await r.stop(); r.configure({ promptError: false });
  await r.rt.send('after-failure-and-restart');
  assert.ok(r.requests().at(-1).value.params.prompt[0].text.includes(r.marker));
  await r.rt._sessionLedger.flush();
  assert.equal(r.entry().sessionMessages, 1);
});

