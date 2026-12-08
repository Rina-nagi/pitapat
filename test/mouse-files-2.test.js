'use strict';

const { assert, test, crypto } = require('./routes-helpers.cjs');
const fs = require('node:fs');
const path = require('node:path');
const { MOUSE, filesHome, fileChange, fileClient, fileState } = require('./mouse-bodies-fixture.cjs');
const deviceKeyAllowed = require('../src/lib/device-key-scope');

for (const [origin, identity] of [['local', 'body'], ['member', 'origin']]) {
  test(`mouse files: real ${identity} device key lists reads writes (${origin} origin)`, async t => {
    const h = await filesHome(t, origin);
    const client = fileClient(h, 'http', identity === 'body' ? h.b.key : h.a.key);
    assert.deepEqual(await client.list(), { homeDevice: fs.readFileSync(path.join(h.dataDir, 'machine-id'), 'utf8').trim(), files: [] });
    assert.deepEqual(await client.read(['AGENTS.md']), { files: [{ path: 'AGENTS.md', content: null }] });
    assert.equal((await client.write([fileChange('AGENTS.md', '设备写入', null)])).results[0].written, true);
    await fileState(client, { 'AGENTS.md': '设备写入' }, identity === 'body' ? 'device-b' : 'device-a');
    await t.test('device authentication and method scope each keep their own boundary', async () => {
      const token = identity === 'body' ? h.b.key : h.a.key;
      assert.equal((await h.call('GET', `/api/mouse-files/${MOUSE}`, undefined, { token: 'not-a-valid-key' })).status, 401);
      assert.equal((await h.call('HEAD', `/api/mouse-files/${MOUSE}`, undefined, { token })).status, 403,
        '同一有效身份可以GET，但ROUTES没放HEAD，不能借Express自动GET穿过');
      await fileState(client, { 'AGENTS.md': '设备写入' }, identity === 'body' ? 'device-b' : 'device-a');
    });
  });
}

test('mouse files: unrelated bound device is rejected by the mouse ownership gate alone', async t => {
  const h = await filesHome(t, 'local');
  const backend = fileClient(h, 'http');
  const readFile = fs.promises.readFile;
  let fileReads = 0;
  t.mock.method(fs.promises, 'readFile', function(file, ...args) {
    if (typeof file === 'string' && file.startsWith(path.join(h.dataDir, 'mouse-files') + path.sep)) fileReads++;
    return readFile.call(this, file, ...args);
  });
  await backend.write([fileChange('SYSTEM.md', '后台保存的', null)]);
  await fileState(backend, { 'SYSTEM.md': '后台保存的' }, null);
  const key = (await h.call('POST', '/api/device-keys', { name: '无关成员', issueId: crypto.randomUUID() })).body;
  assert.equal((await h.push('unrelated', [], key.key)).status, 200);
  for (const [method, suffix, body] of [['GET', '', undefined], ['POST', '/read', { paths: ['SYSTEM.md'] }],
    ['POST', '/write', { changes: [fileChange('SYSTEM.md', '不应写入', (await backend.list()).files[0].sha256)] }]]) {
    await t.test(`unrelated ${method}${suffix} is refused before storage`, async () => {
      assert.equal(deviceKeyAllowed(method, `/api/mouse-files/${MOUSE}${suffix}`), true, '方法路径门已放行，不能替所有权门兜底');
      const reads = fileReads;
      const allowed = await h.call(method, `/api/mouse-files/${MOUSE}${suffix}`, body);
      assert.equal(allowed.status, 200, '相同请求后台令牌确实可达');
      assert.ok(fileReads > reads, '相同合法请求确实触及鼠文件，零读取断言有正对照');
      if (suffix === '/write') {
        assert.equal(allowed.body.results[0].written, true);
        await fileState(backend, { 'SYSTEM.md': '不应写入' }, null);
        assert.equal((await backend.write([fileChange('SYSTEM.md', '后台保存的', (await backend.list()).files[0].sha256)])).results[0].written, true);
        await fileState(backend, { 'SYSTEM.md': '后台保存的' }, null);
      }
      const before = await backend.list();
      if (suffix === '/write') assert.equal(body.changes[0].expectedSha256, before.files[0].sha256, '无权写必须带当前sha，不能由CAS兜底');
      const beforeReads = fileReads;
      const denied = await h.call(method, `/api/mouse-files/${MOUSE}${suffix}`, body, { token: key.key });
      assert.equal(denied.status, 403, `unrelated ${method}${suffix}`);
      assert.equal(fileReads, beforeReads, '无权请求在存储动作前拒绝，不读清单或内容');
      assert.deepEqual(await backend.list(), before);
      await fileState(backend, { 'SYSTEM.md': '后台保存的' }, null);
    });
  }
  await fileState(backend, { 'SYSTEM.md': '后台保存的' }, null);
});

test('mouse files: phone and scoped keys cannot enter any file endpoint', async t => {
  const h = await filesHome(t, 'local');
  const backend = fileClient(h, 'http');
  await backend.write([fileChange('SYSTEM.md', '家里的文件', null)]);
  await fileState(backend, { 'SYSTEM.md': '家里的文件' }, null);
  const phone = h.ctx.phoneKeys.pair(h.ctx.phoneKeys.createCode().code, '文件测试手机').token;
  const scoped = h.ctx.scopedTokens.create('local-m');
  for (const [kind, token] of [['phone', phone], ['scoped', scoped]]) {
    await t.test(`${kind} list read write remain forbidden`, async () => {
      for (const [method, suffix, body] of [['GET', '', undefined], ['POST', '/read', { paths: ['SYSTEM.md'] }],
        ['POST', '/write', { changes: [fileChange('USER.md', '不应创建', null)] }]]) {
        const before = await backend.list();
        assert.equal((await h.call(method, `/api/mouse-files/${MOUSE}${suffix}`, body)).status, 200);
        if (suffix === '/write') {
          await backend.write([fileChange('USER.md', null, (await backend.list()).files.find(entry => entry.path === 'USER.md').sha256)]);
        }
        const baseline = await backend.list();
        assert.equal((await h.call(method, `/api/mouse-files/${MOUSE}${suffix}`, body, { token })).status, 403);
        assert.deepEqual(await backend.list(), baseline);
        assert.deepEqual(baseline, before);
        await fileState(backend, { 'SYSTEM.md': '家里的文件', 'USER.md': null }, null);
      }
    });
  }
});
