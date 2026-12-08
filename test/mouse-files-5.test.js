'use strict';

const { assert, test } = require('./routes-helpers.cjs');
const { filesHome, fileChange, fileClient, fileState } = require('./mouse-bodies-fixture.cjs');

for (const mode of ['http', 'local']) {
  test(`mouse files: ${mode} total bytes are bounded after successful CAS changes only`, async t => {
    const h = await filesHome(t, 'local');
    const client = fileClient(h, mode);
    const block = Buffer.alloc(1024 * 1024, 69), expected = {};
    for (let batch = 0; batch < 2; batch++) {
      const changes = Array.from({ length: 8 }, (_, index) => fileChange(`.agents/skills/total/${batch * 8 + index}.bin`, block, null));
      assert.ok((await client.write(changes)).results.every(result => result.written));
      for (const change of changes) expected[change.path] = block;
      await fileState(client, expected, null);
    }
    await t.test('16 MiB succeeds but one more byte fails the entire batch', async () => {
      const before = await client.list();
      assert.equal(before.files.reduce((total, entry) => total + entry.bytes, 0), 16 * 1024 * 1024);
      await assert.rejects(async () => client.write([fileChange('USER.md', '', null),
        fileChange('.agents/skills/total/extra.bin', 'x', null)]), error => error.statusCode === 413);
      assert.deepEqual(await client.list(), before);
      await fileState(client, { ...expected, 'USER.md': null, '.agents/skills/total/extra.bin': null }, null);
    });
    await t.test('conflicting content does not count toward post-write quota', async () => {
      const file = '.agents/skills/total/empty.bin';
      assert.equal((await client.write([fileChange(file, '', null)])).results[0].written, true);
      expected[file] = '';
      await fileState(client, expected, null);
      const before = await client.list();
      const sha = before.files.find(entry => entry.path === file).sha256;
      assert.deepEqual((await client.write([fileChange(file, block, null)])).results, [{ path: file, written: false, sha256: sha }]);
      assert.deepEqual(await client.list(), before);
      await fileState(client, expected, null);
    });
  });

  test(`mouse files: ${mode} total file count accepts 1000 and rejects 1001 atomically`, async t => {
    const h = await filesHome(t, 'local');
    const client = fileClient(h, mode), expected = {};
    const changes = Array.from({ length: 1000 }, (_, index) => fileChange(`.agents/skills/count/${index}.md`, '', null));
    assert.ok((await client.write(changes)).results.every(result => result.written));
    for (const change of changes) expected[change.path] = '';
    await fileState(client, expected, null);
    const before = await client.list();
    assert.equal(before.files.length, 1000);
    await assert.rejects(async () => client.write([fileChange('USER.md', '', null)]), error => error.statusCode === 413);
    assert.deepEqual(await client.list(), before);
    await fileState(client, { ...expected, 'USER.md': null }, null);
  });
}
