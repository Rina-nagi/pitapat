'use strict';

const { assert, test, crypto } = require('./routes-helpers.cjs');
const fs = require('node:fs');
const path = require('node:path');
const { MOUSE, ORIGIN, filesHome, fileChange, fileClient, fileState } = require('./mouse-bodies-fixture.cjs');
const deviceKeyAllowed = require('../src/lib/device-key-scope');

test('mouse files: roster claim cannot replace a registered body or origin', async t => {
  const h = await filesHome(t, 'member');
  const backend = fileClient(h, 'http');
  const readFile = fs.promises.readFile;
  let fileReads = 0;
  t.mock.method(fs.promises, 'readFile', function(file, ...args) {
    if (typeof file === 'string' && file.startsWith(path.join(h.dataDir, 'mouse-files') + path.sep)) fileReads++;
    return readFile.call(this, file, ...args);
  });
  await backend.write([fileChange('SYSTEM.md', '登记里的文件', null)]);
  await fileState(backend, { 'SYSTEM.md': '登记里的文件' }, null);
  assert.ok(fileReads > 0, '读盘探针先从真实清单与内容读取响过');
  const change = fileChange('SYSTEM.md', '名册不能授权写入', (await backend.list()).files[0].sha256);
  assert.equal((await backend.write([change])).results[0].written, true);
  await fileState(backend, { 'SYSTEM.md': '名册不能授权写入' }, null);
  assert.equal((await backend.write([fileChange('SYSTEM.md', '登记里的文件', (await backend.list()).files[0].sha256)])).results[0].written, true);
  await fileState(backend, { 'SYSTEM.md': '登记里的文件' }, null);
  const empty = await h.push('device-a', [], h.a.key);
  assert.equal(empty.status, 200, JSON.stringify(empty.body));
  const issued = await h.call('POST', '/api/device-keys', { name: '名册成员C', issueId: crypto.randomUUID() });
  assert.equal(issued.status, 200);
  const entry = { ...ORIGIN, id: 'origin-c' };
  const pushed = await h.push('device-c', [entry], issued.body.key);
  assert.equal(pushed.status, 200, JSON.stringify(pushed.body));
  assert.deepEqual(pushed.body.accepted, [entry.id], JSON.stringify(pushed.body));
  const registration = await h.call('GET', '/api/mouse-bodies');
  assert.equal(registration.status, 200);
  assert.deepEqual(registration.body.mice, [{ mouse: MOUSE, origin: { workspaceId: MOUSE, device: 'device-a' }, devices: ['device-b'] }]);
  const before = await backend.list();
  assert.equal(change.expectedSha256, before.files[0].sha256, '同一批合法正控恢复后，无权写仍匹配当前sha');
  for (const [method, suffix, body] of [['GET', '', undefined], ['POST', '/read', { paths: ['SYSTEM.md'] }],
    ['POST', '/write', { changes: [change] }]]) {
    await t.test(`roster-only ${method}${suffix} is refused before storage`, async () => {
      assert.equal(deviceKeyAllowed(method, `/api/mouse-files/${MOUSE}${suffix}`), true);
      const beforeReads = fileReads;
      const reply = await h.call(method, `/api/mouse-files/${MOUSE}${suffix}`, body, { token: issued.body.key });
      assert.equal(reply.status, 403, `roster-only ${method}${suffix}`);
      assert.equal(fileReads, beforeReads, '名册不能授权读清单或内容，拒绝必须在存储动作前');
    });
  }
  assert.deepEqual(await backend.list(), before);
  await fileState(backend, { 'SYSTEM.md': '登记里的文件' }, null);
});
