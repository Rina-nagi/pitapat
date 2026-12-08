'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, until, table, tree, killBackend, captureWindow } = require('./window-process-fixture.cjs');

for (const fault of ['missing', 'bad']) {
  test(`unknown identity from ${fault} process reader blocks only that window until real read succeeds`, {
    timeout: 80000,
  }, async t => {
    const f = fixture(t);
    const first = await f.launch();
    await first.call('send', 'worker', 'before crash');
    const old = await captureWindow(f, first, 'worker');
    const originalFile = await first.call('manifest');
    const original = fs.readFileSync(originalFile, 'utf8');
    await killBackend(first);
    const survivors = f.identities.filter(saved => saved.pid === old.pid || saved.ppid === old.pid);
    fs.writeFileSync(f.faultFile, JSON.stringify(fault));
    const second = await f.launch();
    await assert.rejects(second.call('send', 'worker', 'unknown window must not start'), /上一任窗口进程.*认不准/);
    const blocked = await second.call('status');
    assert.equal(blocked.pid, null, 'unknown identity must keep this window unspawned');
    assert.equal(blocked.processAlive, false);
    assert.match(blocked.process.reason, /认不准.*没有启动/);
    assert.equal(fs.readFileSync(originalFile, 'utf8'), original, 'unknown record is kept unchanged');
    const after = await table();
    assert.ok(survivors.some(saved => after.some(row => row.pid === saved.pid && row.birthMs === saved.birthMs && !row.zombie)),
      'an unrecognized predecessor is not killed');
    assert.match(second.output(), /认不出，没收/);
    const log = fs.readFileSync(path.join(f.root, 'data/server-log.jsonl'), 'utf8');
    assert.match(log, /上一任窗口进程.*认不准/, 'reason is visible in the production flow log');
    fs.unlinkSync(f.faultFile);
    const readers = await second.call('readerPids');
    await until(async () => !(await table()).some(row => readers.includes(row.pid) && !row.zombie), 'fake readers exit after repair');
    const result = await second.call('send', 'worker', 'same backend retries with real process reader');
    assert.ok(result.text.length >= 200000);
    await captureWindow(f, second, 'worker');
    assert.equal(fs.existsSync(originalFile), false);
    const final = await table();
    assert.equal(survivors.some(saved => final.some(row => row.pid === saved.pid && row.birthMs === saved.birthMs && !row.zombie)), false,
      'real process reader then collects the predecessor before restart');
    const own = JSON.parse(fs.readFileSync(await second.call('manifest'), 'utf8')).entries;
    assert.equal(own.length, 1);
    assert.ok(tree(final.find(row => row.pid === own[0].pid), final).length);
  });
}
