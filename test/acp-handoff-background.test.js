'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture, rows, until } = require('./acp-handoff-fixture.cjs');

for (const phase of ['还没读回来', '读不到']) {
  test(`表三 量到的数到了线 × ${phase}：真调度器没有数就不到线`, async t => {
    const r = fixture(t);
    r.configure({ percentage: 93.57, ...(phase === '还没读回来' ? { hangModels: true } : { catalogError: true }) });
    await r.warm();
    if (phase === '读不到') await r.rt.runner.context.reading;
    else await until(() => rows(r.wire).some(row => row.kind === 'models'));
    r.enableAuto(1);
    await r.rt.send('still-no-window-number');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(r.saved().contextTokens, null);
    assert.equal(r.saved().contextWindow, null);
    assert.equal(r.washes.length, 0);
    assert.equal(r.handoffs().length, 0);
    assert.equal(r.rt.currentOpeningHandoffFile(), null);
    assert.equal(rows(r.wire).filter(row => row.kind === 'models').length, 1);
  });
}
