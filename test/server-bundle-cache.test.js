const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const serverBundle = require('../desktop/main/serverBundle');
const ServerBundleCache = require('../desktop/main/ServerBundleCache');

function fixture(t, update = {}, beforeFetch = () => {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-cache-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const resourcesPath = path.join(home, 'resources');
  const userData = path.join(home, 'data');
  fs.mkdirSync(resourcesPath);
  fs.writeFileSync(path.join(resourcesPath, 'app-update.yml'), 'provider: github\nowner: test-owner\nrepo: test-repo\n');
  const asset = Buffer.from('fixture binary');
  const names = serverBundle.forVersion('2.9.3');
  const folder = path.join(userData, 'server-bundles', names.version);
  const sha256 = createHash('sha256').update(asset).digest('hex');
  const manifest = { name: names.name, version: names.version, platform: names.platform, arch: names.arch,
    node: '22.1.0', pi: '0.4.0', commit: 'fixture', sha256, size: asset.length, unpackedSize: 100, ...update };
  const urls = [];
  const cache = new ServerBundleCache({ userData, resourcesPath, fetch: async url => {
    beforeFetch();
    urls.push(url);
    return new Response(url.endsWith('.json') ? JSON.stringify(manifest) : asset);
  } });
  return { home, resourcesPath, userData, asset, names, folder, urls, manifest,
    get: () => cache.get(names.version, new AbortController().signal) };
}

test('从 App 打包配置读取发布仓，先核清单再取包；核过缓存后不重复取', async t => {
  const f = fixture(t);
  assert.deepEqual(f.names, { name: 'pitapat-server', version: '2.9.3', platform: 'linux', arch: 'x64',
    stem: 'pitapat-server-2.9.3-linux-x64', archive: 'pitapat-server-2.9.3-linux-x64.tar.xz',
    manifest: 'pitapat-server-2.9.3-linux-x64.json' });
  const first = await f.get();
  assert.deepEqual(fs.readFileSync(first.file), f.asset);
  assert.deepEqual(f.urls, ['https://github.com/test-owner/test-repo/releases/download/v2.9.3/' + f.names.manifest,
    'https://github.com/test-owner/test-repo/releases/download/v2.9.3/' + f.names.archive]);
  assert.deepEqual(await f.get(), first);
  assert.equal(f.urls.length, 2);
});

test('缓存包与同处清单的大小或指纹不符，先删缓存再从发布页重取', async t => {
  for (const corrupt of [asset => asset.subarray(1), asset => Buffer.from(asset).fill(0, 0, 1)]) {
    const absentOnFetch = [];
    const f = fixture(t, {}, () => {
      for (const entry of absentOnFetch) assert.equal(fs.existsSync(entry), false);
    });
    const { file } = await f.get();
    fs.writeFileSync(file, corrupt(f.asset));
    const manifestFile = path.join(f.folder, f.names.manifest);
    absentOnFetch.push(file, manifestFile);
    assert.equal((await f.get()).file, file);
    assert.deepEqual(fs.readFileSync(file), f.asset);
    assert.deepEqual(JSON.parse(fs.readFileSync(manifestFile, 'utf8')), f.manifest);
    assert.deepEqual(f.urls.slice(2), f.urls.slice(0, 2));
  }
});

test('重开时先清上回被杀留下的后台包半成品，不动其他文件', async t => {
  const f = fixture(t);
  fs.mkdirSync(f.folder, { recursive: true });
  fs.writeFileSync(path.join(f.folder, `${f.names.archive}.part-fixture`), 'half');
  fs.writeFileSync(path.join(f.folder, `${f.names.manifest}.part-fixture`), 'half');
  fs.writeFileSync(path.join(f.folder, 'other.part-fixture'), 'keep');
  const { file } = await f.get();
  assert.deepEqual(fs.readFileSync(file), f.asset);
  assert.deepEqual(fs.readdirSync(f.folder).sort(), [f.names.archive, f.names.manifest, 'other.part-fixture'].sort());
});

test('下包 60 秒没进新字节就取消并删两个半成品', async t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let downloaded;
  const firstByte = new Promise(resolve => { downloaded = resolve; });
  const cache = new ServerBundleCache({ userData: f.userData, resourcesPath: f.resourcesPath, fetch: async url => (
    new Response(url.endsWith('.json') ? JSON.stringify(f.manifest) : new ReadableStream({
      start(stream) { stream.enqueue(f.asset.subarray(0, 1)); },
    }))
  ) });
  const pending = cache.get(f.names.version, new AbortController().signal, downloaded);
  const failure = assert.rejects(pending, /60 秒没有收到数据/);
  assert.equal(await firstByte, 1);
  t.mock.timers.tick(59_999);
  assert.ok(fs.readdirSync(f.folder).some(file => file.includes('.part-')));
  t.mock.timers.tick(1);
  await failure;
  assert.deepEqual(fs.readdirSync(f.folder), []);
});

test('下载的 sha256 错一位不落盘，临时文件也不留', async t => {
  const correct = createHash('sha256').update('fixture binary').digest('hex');
  const f = fixture(t, { sha256: (correct[0] === '0' ? '1' : '0') + correct.slice(1) });
  await assert.rejects(f.get(), /指纹没有对上/);
  assert.deepEqual(fs.readdirSync(f.folder), []);
});

test('清单的产品名、版本、平台或架构错，拒绝开始下载 tar', async t => {
  for (const bad of [{name: 'other'}, {version: '0.0.0'}, {platform: 'darwin'}, {arch: 'arm64'}]) {
    const f = fixture(t, bad);
    await assert.rejects(f.get(), /清单与这一版本不符/);
    assert.equal(f.urls.length, 1);
    assert.deepEqual(fs.readdirSync(f.folder), []);
  }
});

test('没有发布配置的开发版只用核过的缓存，未放包时说放哪', async t => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.resourcesPath, 'app-update.yml'));
  const signal = new AbortController().signal;
  const cache = new ServerBundleCache({ userData: f.userData, resourcesPath: f.resourcesPath,
    fetch: () => assert.fail('开发版不联网') });
  await assert.rejects(cache.get(f.names.version, signal), error => error.message.includes(f.folder));
  fs.writeFileSync(path.join(f.folder, f.names.manifest), JSON.stringify(f.manifest));
  fs.writeFileSync(path.join(f.folder, f.names.archive), f.asset);
  assert.equal((await cache.get(f.names.version, signal)).file, path.join(f.folder, f.names.archive));
});
