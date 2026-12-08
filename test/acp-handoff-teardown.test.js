'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { alive, assertWindowsCommandExited, background, fixture, once, pending, rows, until } = require('./acp-handoff-fixture.cjs');

for (const column of ['A', 'B', 'C', 'D']) {
  test(`表二 后台kill-9真owner、重建Manager读回 × ${column}`, async t => {
    const r = await pending(t), file = r.rt.currentOpeningHandoffFile();
    const owner = await background(t, r, column);
    const births = rows(r.wire).filter(row => row.kind === 'agent' || row.kind === 'models');
    if (column === 'A') assert.equal(births.length, 0);
    else {
      assert.ok(Number.isInteger(owner.agentPid));
      assert.deepEqual(births.filter(row => row.kind === 'agent').map(row => row.pid), [owner.agentPid]);
      assert.equal(births.filter(row => row.kind === 'models').length, 1);
    }
    const childPids = births.map(row => row.pid);
    assert.ok(childPids.every(pid => Number.isInteger(pid) && pid > 0));
    const closed = once(owner, 'close'); owner.kill('SIGKILL'); await closed;
    await until(() => childPids.every(pid => !alive(pid)));
    for (const pid of childPids) await assertWindowsCommandExited(r.command, pid);
    assert.equal(r.saved().sessionMessages, column === 'D' ? 1 : 0);
    await r.reopen(); assert.equal(r.rt.currentOpeningHandoffFile(), file);
    await r.rt.send('after-real-owner-killed');
    assert.equal(r.requests().at(-1).value.params.prompt[0].text.includes(r.marker), column !== 'D');
  });
}

for (const action of ['Kiro进程没了', '窗口停', '归档/删共用Manager.remove', '换走脑子']) {
  test(`表三 ${action} × 清单子进程在跑 / 真进程回收`, async t => {
    const r = fixture(t); r.configure({ hangModels: true }); await r.warm();
    const pid = await until(() => rows(r.wire).find(row => row.kind === 'models')?.pid);
    assert.equal(alive(pid), true);
    if (action === 'Kiro进程没了') {
      const closed = once(r.rt.proc, 'close'); r.rt.proc.kill('SIGTERM'); await closed; r.rt.stop();
    } else if (action === '窗口停') await r.stop();
    else if (action === '归档/删共用Manager.remove') assert.equal(r.manager.remove('switcher'), true);
    else assert.equal((await r.switchTo('claude')).carried, 'handoff');
    await until(() => !alive(pid));
    await assertWindowsCommandExited(r.command, pid);
    assert.equal(r.logs().some(row => row.text.includes('Kiro 的型号窗口大小读不到')), false);
  });
}

