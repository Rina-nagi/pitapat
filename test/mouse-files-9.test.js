'use strict';

const { assert, test } = require('./routes-helpers.cjs');
const fs = require('node:fs');
const { MOUSE, BODY, filesHome, fileChange, fileTree } = require('./mouse-bodies-fixture.cjs');

for (const mode of ['http', 'local']) {
  test(`mouse files: C-001 ${mode} real reserved mouse ids use encoded directories`, async t => {
    const h = await filesHome(t, 'local');
    const entries = [];
    for (const mouse of ['con', 'nul']) {
      entries.push({ ...BODY, id: `original-${mouse}`, mouse, name: `保留名-${mouse}`, mouseName: `保留名-${mouse}`, mouseAliases: [] });
      assert.deepEqual((await h.push('device-a', entries, h.a.key)).body.accepted, entries.map(entry => entry.id));
      assert.equal((await h.add(mouse)).status, 200, '只通过真实登记入口，不造不存在的身份');
      const changes = [fileChange('SYSTEM.md', `文件属于${mouse}`, null)];
      if (mode === 'local') {
        assert.equal((await h.mouseFiles.write(mouse, changes, null)).results[0].written, true);
        assert.equal((await h.mouseFiles.list(mouse)).files.length, 1);
        assert.deepEqual(await h.mouseFiles.read(mouse, ['SYSTEM.md']),
          { files: [{ path: 'SYSTEM.md', content: Buffer.from(`文件属于${mouse}`).toString('base64') }] });
      } else {
        const write = await h.call('POST', `/api/mouse-files/${mouse}/write`, { changes }, { token: h.b.key });
        assert.equal(write.status, 200); assert.equal(write.body.results[0].written, true);
        const list = await h.call('GET', `/api/mouse-files/${mouse}`, undefined, { token: h.b.key });
        assert.equal(list.status, 200); assert.equal(list.body.files.length, 1);
        assert.equal(list.body.files[0].device, 'device-b');
        const read = await h.call('POST', `/api/mouse-files/${mouse}/read`, { paths: ['SYSTEM.md'] }, { token: h.b.key });
        assert.equal(read.status, 200);
        assert.deepEqual(read.body, { files: [{ path: 'SYSTEM.md', content: Buffer.from(`文件属于${mouse}`).toString('base64') }] });
      }
      const paths = fs.readdirSync(h.dataDir, { recursive: true });
      const hasSegment = segment => paths.some(file => file.split(/[\\/]/).includes(segment));
      assert.equal(hasSegment('mouse-files'), true, '同一批真实路径先证明段探针会响');
      assert.equal(hasSegment(mouse), false, '不能把Windows保留鼠id原样作为任何文件或目录段');
    }
    assert.deepEqual((await h.mouseFiles.list(MOUSE)).files, [], '保留名的文件不混进原鼠');
  });
}

test('mouse files: C-001 invalid mouse ids return not_registered over real HTTP without creating files', async t => {
  const h = await filesHome(t, 'local');
  const positive = await h.call('POST', `/api/mouse-files/${MOUSE}/write`, { changes: [fileChange('SYSTEM.md', '正常的真写', null)] });
  assert.equal(positive.status, 200);
  const before = fileTree(h.root);
  for (const mouse of ['bad/id', 'bad..id', 'x'.repeat(300)]) {
    for (const token of [undefined, h.b.key]) {
      for (const [method, suffix, body] of [['GET', '', undefined], ['POST', '/read', { paths: ['SYSTEM.md'] }],
        ['POST', '/write', { changes: [fileChange('SYSTEM.md', '不应创建', null)] }]]) {
        const reply = await h.call(method, `/api/mouse-files/${encodeURIComponent(mouse)}${suffix}`, body, token ? { token } : {});
        assert.equal(reply.status, 404);
        assert.equal(reply.body.error, 'not_registered');
      }
    }
    assert.deepEqual(fileTree(h.root), before);
  }
});
