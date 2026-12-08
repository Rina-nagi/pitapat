'use strict';

const { assert, crypto, test } = require('./routes-helpers.cjs');
const fs = require('node:fs');
const path = require('node:path');
const MouseFiles = require('../src/lib/mouse-files');
const MouseBodies = require('../src/lib/mouse-bodies');
const { DOC_FILES, DOC_LIMIT } = require('../src/lib/workspace-docs');
const { startServer } = require('./server-cli-fixture.cjs');
const { MOUSE, standalone, fileChange } = require('./mouse-bodies-fixture.cjs');

test('mouse files: manifest rename failure preserves the old list and readable contents across real restart', async t => {
  const h = await standalone(t);
  let server = h.server;
  const call = (method, suffix, body) => h.call(server, method, `/api/mouse-files/${MOUSE}${suffix}`, body);
  const key = (await h.call(server, 'POST', '/api/device-keys', { name: '重启身体', issueId: crypto.randomUUID() })).body;
  assert.equal((await h.call(server, 'POST', '/api/group/roster', { device: 'restart-body', entries: [] }, key.key)).status, 200);
  assert.equal((await h.call(server, 'POST', '/api/mouse-bodies', { mouse: MOUSE, device: 'restart-body' })).status, 200);
  const written = await call('POST', '/write', { changes: [fileChange('SYSTEM.md', '重启前的旧内容', null)] });
  assert.equal(written.status, 200); assert.equal(written.body.results[0].written, true);
  const oldList = await call('GET', '', undefined);
  const oldRead = await call('POST', '/read', { paths: ['SYSTEM.md'] });
  assert.equal(oldList.status, 200); assert.equal(oldRead.status, 200);
  assert.equal(oldRead.body.files[0].content, Buffer.from('重启前的旧内容').toString('base64'));
  const sha = oldList.body.files[0].sha256;
  const directory = path.join(h.dataDir, 'mouse-files', crypto.createHash('sha256').update(MOUSE).digest('hex'));
  const index = path.join(directory, 'index.json'), evidence = path.join(h.fakeHome, 'rename-evidence.json');
  const injection = path.join(h.fakeHome, 'fail-manifest-rename.cjs');
  fs.writeFileSync(injection, `const fs = require('node:fs');
const path = require('node:path');
const rename = fs.renameSync;
fs.renameSync = function(from, to) {
  if (to === ${JSON.stringify(index)}) {
    const files = JSON.parse(fs.readFileSync(from, 'utf8')).files;
    fs.writeFileSync(${JSON.stringify(evidence)}, JSON.stringify({ contentReady: Object.values(files).every(entry =>
      fs.existsSync(path.join(path.dirname(to), 'contents', entry.sha256))) }));
    throw Object.assign(new Error('injected manifest rename failure'), { code: 'EIO' });
  }
  return rename.apply(this, arguments);
};
`);
  await server.stop();
  server = await startServer(t, h.fakeHome, h.dataDir, { NODE_OPTIONS: `--require ${JSON.stringify(injection)}` });
  assert.deepEqual(await call('GET', '', undefined), oldList, '第一次真实重启仍有原清单和台号时刻');
  assert.deepEqual(await call('POST', '/read', { paths: ['SYSTEM.md'] }), oldRead);
  const failed = await call('POST', '/write', { changes: [fileChange('SYSTEM.md', '只写完内容的新版本', sha), fileChange('USER.md', '半批不能可见', null)] });
  assert.equal(failed.status, 500);
  const contentReady = JSON.parse(fs.readFileSync(evidence, 'utf8')).contentReady;
  assert.equal(contentReady, true, '清单提交前所有新sha内容必须已存在；反转写入顺序不能假绿');
  assert.deepEqual(await call('GET', '', undefined), oldList);
  assert.deepEqual(await call('POST', '/read', { paths: ['SYSTEM.md'] }), oldRead);
  await server.stop();
  server = await startServer(t, h.fakeHome, h.dataDir);
  assert.deepEqual(await call('GET', '', undefined), oldList, '半写失败后真重启仍是旧清单');
  assert.deepEqual(await call('POST', '/read', { paths: ['SYSTEM.md'] }), oldRead);
  assert.equal((await call('POST', '/read', { paths: ['USER.md'] })).body.files[0].content, null);
  await server.stop();
  const bodies = new MouseBodies({ file: h.file, workspaces: () => [], bindings: () => [],
    writeBinding: () => assert.fail('不应写登记'), say: () => assert.fail('登记应可读') });
  const create = () => new MouseFiles({ directory: h.dataDir, bodies, docFiles: DOC_FILES, docLimit: DOC_LIMIT,
    say: () => assert.fail('正常清理不应警告') });
  let local = create();
  assert.deepEqual(await local.list(MOUSE), oldList.body);
  assert.deepEqual(await local.read(MOUSE, ['SYSTEM.md']), oldRead.body);
  const rename = fs.renameSync;
  let localReady = false;
  const fault = t.mock.method(fs, 'renameSync', function(from, to) {
    if (to === index) {
      const files = JSON.parse(fs.readFileSync(from, 'utf8')).files;
      localReady = Object.values(files).every(entry => fs.existsSync(path.join(directory, 'contents', entry.sha256)));
      throw Object.assign(new Error('injected local manifest failure'), { code: 'EIO' });
    }
    return rename.apply(this, arguments);
  });
  await assert.rejects(local.write(MOUSE, [fileChange('SYSTEM.md', '本机半写的新内容', sha)], null), error => error.statusCode === 500);
  fault.mock.restore();
  assert.equal(localReady, true);
  local = create();
  assert.deepEqual(await local.list(MOUSE), oldList.body, '本机函数重新实例化仍是旧清单');
  assert.deepEqual(await local.read(MOUSE, ['SYSTEM.md']), oldRead.body);
});
