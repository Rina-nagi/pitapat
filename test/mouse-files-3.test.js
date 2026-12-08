'use strict';

const { assert, test } = require('./routes-helpers.cjs');
const fs = require('node:fs');
const path = require('node:path');
const { filesHome, fileChange, fileClient, fileState, fileTree } = require('./mouse-bodies-fixture.cjs');

for (const mode of ['http', 'local']) {
  test(`mouse files: ${mode} unregistered mouse and invalid paths have no filesystem side effects`, async t => {
    const h = await filesHome(t, 'local');
    const client = fileClient(h, mode);
    const readFile = fs.promises.readFile;
    let fileReads = 0;
    t.mock.method(fs.promises, 'readFile', function(file, ...args) {
      if (typeof file === 'string' && file.startsWith(path.join(h.dataDir, 'mouse-files') + path.sep)) fileReads++;
      return readFile.call(this, file, ...args);
    });
    const initial = fileTree(h.root);
    assert.equal((await client.write([fileChange('SYSTEM.md', '路径正对照', null)])).results[0].written, true);
    await fileState(client, { 'SYSTEM.md': '路径正对照' }, null);
    assert.notDeepEqual(fileTree(h.root), initial, '完整文件清单和内容探针先证明能看见真正的写入');
    assert.ok(fileReads > 0, '读盘计数先用真实清单和内容读取作正对照');
    await t.test('unregistered list read write return not_registered and create nothing', async () => {
      const before = fileTree(h.root);
      if (mode === 'local') {
        for (const call of [() => h.mouseFiles.list('unknown'), () => h.mouseFiles.read('unknown', ['SYSTEM.md']),
          () => h.mouseFiles.write('unknown', [fileChange('SYSTEM.md', '不能创建', null)], null)]) {
          await assert.rejects(async () => call(), error => error.statusCode === 404 && error.code === 'not_registered');
        }
      } else {
        for (const [method, suffix, body] of [['GET', '', undefined], ['POST', '/read', { paths: ['SYSTEM.md'] }],
          ['POST', '/write', { changes: [fileChange('SYSTEM.md', '不能创建', null)] }]]) {
          const reply = await h.call(method, `/api/mouse-files/unknown${suffix}`, body);
          assert.equal(reply.status, 404);
          assert.equal(reply.body.error, 'not_registered');
        }
      }
      assert.deepEqual(fileTree(h.root), before);
    });
    for (const [name, file] of [['dotdot', '.agents/skills/recipe/../escape.md'], ['absolute', '/SYSTEM.md'],
      ['backslash', '.agents/skills/recipe/\\escape.md'], ['nul', '.agents/skills/recipe/a\0b.md'],
      ['factory skill', '.agents/skills/mousecrew-workflow/SKILL.md'], ['other root', 'other.md'],
      ['too deep', '.agents/skills/recipe/a/b/c/d/e/f.md']]) {
      await t.test(`${name} rejects the whole read and write batch`, async () => {
        const before = fileTree(h.root);
        const listed = await client.list();
        const beforeReads = fileReads;
        await assert.rejects(async () => client.write([fileChange('USER.md', '不能部分保存', null), fileChange(file, '越界', null)]),
          error => error.statusCode === 400);
        await assert.rejects(async () => client.read(['SYSTEM.md', file]), error => error.statusCode === 400);
        assert.equal(fileReads, beforeReads, '坏路径整批不得读清单或任何内容，合法那份也不能先读');
        assert.deepEqual(await client.list(), listed);
        assert.deepEqual(fileTree(h.root), before, '假家数据目录上一层所有文件名和字节都不变');
        await fileState(client, { 'SYSTEM.md': '路径正对照', 'USER.md': null }, null);
      });
    }
    await t.test('malformed sha base64 and duplicate paths fail before committing any file', async () => {
      const before = await client.list();
      for (const changes of [[{ ...fileChange('USER.md', '字节', null), content: 'not base64' }],
        [{ ...fileChange('USER.md', '字节', null), expectedSha256: 'bad' }],
        [{ ...fileChange('USER.md', '字节', null), extra: true }],
        [fileChange('USER.md', '一', null), fileChange('USER.md', '二', null)]]) {
        await assert.rejects(async () => client.write(changes), error => error.statusCode === 400);
        assert.deepEqual(await client.list(), before);
        await fileState(client, { 'SYSTEM.md': '路径正对照', 'USER.md': null }, null);
      }
      if (mode === 'http') {
        for (const [suffix, body] of [['/read', { paths: ['SYSTEM.md'], extra: true }],
          ['/write', { changes: [fileChange('USER.md', '不能部分写', null)], extra: true }]]) {
          const reply = await h.call('POST', `/api/mouse-files/mouse-m${suffix}`, body);
          assert.equal(reply.status, 400);
          assert.equal(reply.body.error, 'invalid_request');
          assert.deepEqual(await client.list(), before);
          await fileState(client, { 'SYSTEM.md': '路径正对照', 'USER.md': null }, null);
        }
      }
    });
  });
}
