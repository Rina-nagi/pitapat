'use strict';

const { assert, test } = require('./routes-helpers.cjs');
const { DOC_LIMIT } = require('../src/lib/workspace-docs');
const { filesHome, fileChange, fileClient, fileState } = require('./mouse-bodies-fixture.cjs');

for (const mode of ['http', 'local']) {
  test(`mouse files: ${mode} per-file and batch byte limits`, async t => {
    const h = await filesHome(t, 'local');
    const client = fileClient(h, mode);
    const expected = {};
    for (const [name, file, limit] of [['document', 'SYSTEM.md', DOC_LIMIT], ['skill', '.agents/skills/limit/exact.bin', 1024 * 1024]]) {
      await t.test(`${name} accepts its exact limit and rejects one extra byte atomically`, async () => {
        expected[file] = Buffer.alloc(limit, 65);
        assert.equal((await client.write([fileChange(file, expected[file], null)])).results[0].written, true);
        await fileState(client, expected, null);
        const before = await client.list();
        const sha = before.files.find(entry => entry.path === file).sha256;
        await assert.rejects(async () => client.write([fileChange('USER.md', '不能留下半批', null),
          fileChange(file, Buffer.alloc(limit + 1, 66), sha)]), error => error.statusCode === 413);
        assert.deepEqual(await client.list(), before);
        await fileState(client, { ...expected, 'USER.md': null }, null);
      });
    }
    await t.test('write batch accepts 8 MiB and rejects 9 MiB without partial writes', async () => {
      const block = Buffer.alloc(1024 * 1024, 67);
      const changes = Array.from({ length: 8 }, (_, index) => fileChange(`.agents/skills/batch/${index}.bin`, block, null));
      assert.ok((await client.write(changes)).results.every(result => result.written));
      for (const change of changes) expected[change.path] = block;
      await fileState(client, expected, null);
      const before = await client.list();
      const tooMuch = Array.from({ length: 9 }, (_, index) => fileChange(`.agents/skills/overflow/${index}.bin`, block, null));
      await assert.rejects(async () => client.write(tooMuch), error => error.statusCode === 413);
      assert.deepEqual(await client.list(), before);
      await fileState(client, expected, null);
    });
    await t.test('read batch accepts 8 MiB and rejects 9 MiB', async () => {
      const block = Buffer.alloc(1024 * 1024, 68);
      assert.equal((await client.write([fileChange('.agents/skills/batch/8.bin', block, null)])).results[0].written, true);
      expected['.agents/skills/batch/8.bin'] = block;
      await fileState(client, expected, null);
      const paths = Array.from({ length: 9 }, (_, index) => `.agents/skills/batch/${index}.bin`);
      assert.equal((await client.read(paths.slice(0, 8))).files.length, 8);
      const before = await client.list();
      await assert.rejects(async () => client.read(paths), error => error.statusCode === 413);
      assert.deepEqual(await client.list(), before);
    });
  });
}
