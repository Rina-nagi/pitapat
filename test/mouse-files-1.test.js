'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { assert, test, crypto } = require('./routes-helpers.cjs');
const { filesHome, fileChange, fileClient, fileState } = require('./mouse-bodies-fixture.cjs');

for (const mode of ['http', 'local']) {
  test(`mouse files: ${mode} conditional writes and missing reads`, async t => {
    const h = await filesHome(t, 'local');
    const client = fileClient(h, mode, mode === 'http' ? h.b.key : undefined);
    const device = mode === 'http' ? 'device-b' : null;
    const expected = {};
    let initialSha, currentSha;
    await t.test('registered mouse without files lists empty', async () => {
      assert.deepEqual(await client.list(), { homeDevice: fs.readFileSync(path.join(h.dataDir, 'machine-id'), 'utf8').trim(), files: [] });
      assert.deepEqual(await client.read(['SYSTEM.md']), { files: [{ path: 'SYSTEM.md', content: null }] });
    });
    await t.test('null expectation creates a missing file', async () => {
      const reply = await client.write([fileChange('SYSTEM.md', '初版', null)]);
      initialSha = crypto.createHash('sha256').update('初版').digest('hex');
      assert.deepEqual(reply, { results: [{ path: 'SYSTEM.md', written: true, sha256: initialSha }] });
      expected['SYSTEM.md'] = '初版';
      await fileState(client, expected, device);
    });
    await t.test('matching sha replaces content and records current time and device', async () => {
      const before = (await client.list()).files[0].modifiedAt;
      const reply = await client.write([fileChange('SYSTEM.md', '第二版', initialSha)]);
      currentSha = crypto.createHash('sha256').update('第二版').digest('hex');
      assert.deepEqual(reply.results, [{ path: 'SYSTEM.md', written: true, sha256: currentSha }]);
      expected['SYSTEM.md'] = '第二版';
      const listed = await fileState(client, expected, device);
      assert.ok(Date.parse(listed[0].modifiedAt) >= Date.parse(before));
    });
    await t.test('null expectation conflicts with an existing file', async () => {
      const before = await client.list();
      assert.deepEqual((await client.write([fileChange('SYSTEM.md', '不能盖掉', null)])).results,
        [{ path: 'SYSTEM.md', written: false, sha256: currentSha }]);
      assert.deepEqual(await client.list(), before);
      await fileState(client, expected, device);
    });
    await t.test('stale sha conflicts and reports the authoritative current sha', async () => {
      const before = await client.list();
      assert.deepEqual((await client.write([fileChange('SYSTEM.md', '不能盖掉', initialSha)])).results,
        [{ path: 'SYSTEM.md', written: false, sha256: currentSha }]);
      assert.deepEqual(await client.list(), before);
      await fileState(client, expected, device);
    });
    await t.test('matching deletion removes the listing and reads back null', async () => {
      assert.deepEqual((await client.write([fileChange('SYSTEM.md', null, currentSha)])).results,
        [{ path: 'SYSTEM.md', written: true, sha256: null }]);
      expected['SYSTEM.md'] = null;
      await fileState(client, expected, device);
    });
    await t.test('three changes commit first and third while second conflicts', async () => {
      const seeded = await client.write([fileChange('CLAUDE.md', '保留的第二份', null)]);
      expected['CLAUDE.md'] = '保留的第二份';
      await fileState(client, expected, device);
      const changes = [fileChange('SYSTEM.md', '新的第一份', null), fileChange('CLAUDE.md', '不该替换', initialSha),
        fileChange('.agents/skills/cooking/recipe.md', '新的第三份', null)];
      const reply = await client.write(changes);
      assert.deepEqual(reply.results.map(result => result.written), [true, false, true]);
      assert.equal(reply.results[1].sha256, seeded.results[0].sha256);
      expected['SYSTEM.md'] = '新的第一份';
      expected['.agents/skills/cooking/recipe.md'] = '新的第三份';
      expected['USER.md'] = null;
      await fileState(client, expected, device);
    });
    await t.test('missing read returns null alongside existing content', async () => {
      assert.deepEqual(await client.read(['USER.md', 'CLAUDE.md']), { files: [
        { path: 'USER.md', content: null }, { path: 'CLAUDE.md', content: Buffer.from('保留的第二份').toString('base64') },
      ] });
    });
  });
}
