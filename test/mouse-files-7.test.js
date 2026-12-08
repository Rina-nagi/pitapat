'use strict';

const { assert, test } = require('./routes-helpers.cjs');
const fs = require('node:fs');
const path = require('node:path');
const MouseFiles = require('../src/lib/mouse-files');
const { MOUSE, filesHome, fileChange, fileClient, fileState } = require('./mouse-bodies-fixture.cjs');

for (const mode of ['http', 'local']) {
  test(`mouse files: ${mode} simultaneous batches compare sha only when their mouse reaches the queue head`, async t => {
    const h = await filesHome(t, 'member');
    const first = fileClient(h, mode, h.a.key), second = fileClient(h, mode, h.b.key);
    const seed = await first.write([fileChange('SYSTEM.md', '共同旧版', null)]);
    await fileState(first, { 'SYSTEM.md': '共同旧版' }, mode === 'http' ? 'device-a' : null);
    const oldSha = seed.results[0].sha256;
    const index = path.join(h.dataDir, 'mouse-files', require('node:crypto').createHash('sha256').update(MOUSE).digest('hex'), 'index.json');
    const readFile = fs.promises.readFile, write = MouseFiles.prototype.write;
    let notifyRead, releaseRead, notifySecond, reads = 0, writes = 0;
    const entered = new Promise(resolve => { notifyRead = resolve; });
    const gate = new Promise(resolve => { releaseRead = resolve; });
    const secondEntered = new Promise(resolve => { notifySecond = resolve; });
    const readMock = t.mock.method(fs.promises, 'readFile', async function(file, ...args) {
      if (file === index) {
        reads++;
        if (reads === 1) { notifyRead(); await gate; }
      }
      return readFile.call(this, file, ...args);
    });
    const writeMock = t.mock.method(MouseFiles.prototype, 'write', function(...args) {
      if (args[0] === MOUSE && ++writes === 2) notifySecond();
      return write.apply(this, args);
    });
    t.after(() => releaseRead());
    const a = first.write([fileChange('SYSTEM.md', '甲新版本', oldSha)]);
    await entered;
    const b = second.write([fileChange('SYSTEM.md', '乙不该盖掉甲', oldSha)]);
    await secondEntered;
    await new Promise(resolve => setImmediate(resolve));
    const earlyReads = reads;
    assert.equal((await h.add('mouse-other')).status, 200);
    const independent = await h.call('POST', '/api/mouse-files/mouse-other/write', { changes: [fileChange('SYSTEM.md', '另一只不排这条队', null)] });
    assert.equal(independent.status, 200, '另一只鼠不等被暂停的鼠');
    assert.equal(independent.body.results[0].written, true);
    assert.equal((await h.call('GET', '/api/mouse-files/mouse-other')).body.files.length, 1);
    assert.equal((await h.call('POST', '/api/mouse-files/mouse-other/read', { paths: ['SYSTEM.md'] })).body.files[0].content,
      Buffer.from('另一只不排这条队').toString('base64'));
    releaseRead();
    const [left, right] = await Promise.all([a, b]);
    readMock.mock.restore(); writeMock.mock.restore();
    assert.equal(earlyReads, 1, '后批在轮到前不能读取旧清单或比较旧sha');
    assert.equal(left.results[0].written, true);
    assert.deepEqual(right.results, [{ path: 'SYSTEM.md', written: false, sha256: left.results[0].sha256 }]);
    await fileState(first, { 'SYSTEM.md': '甲新版本' }, mode === 'http' ? 'device-a' : null);
  });
}
