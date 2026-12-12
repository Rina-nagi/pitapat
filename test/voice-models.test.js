const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const VoiceModels = require('../src/lib/voice-models');
const VoiceListener = require('../src/lib/voice-listener');
const { directory, modelFiles, Worker, settings, settle } = require('./voice-fixture.cjs');

const bytes = Buffer.from('complete voice model');
function response(body, status = 200, headers = {}) {
  return { status, headers: new Headers(headers), close: async () => {},
    stream: async function* () { yield body; } };
}
function fixture(t, request) {
  const files = modelFiles(bytes);
  return new VoiceModels({ directory: directory(t), files, request });
}

test('两路同时等只下一份；模型就绪后状态与ensure不读正文算sha', async t => {
  let calls = 0;
  const models = fixture(t, async options => {
    assert.equal(options.timeoutMs, undefined);
    assert.equal(options.idleTimeoutMs, 60000);
    calls++; return response(bytes);
  });
  const worker = new Worker();
  const listener = new VoiceListener({ worker, models, settings: settings(t), modelDir: models.directory });
  await Promise.all([0, 1].map(() => new Promise(resolve => {
    const session = listener.open({ onEvent: event => { if (event.state === 'ready') { session.close(); resolve(); } } });
  })));
  assert.equal(calls, 3);
  assert.equal(models.status().state, 'ready');
  const read = t.mock.method(fs, 'createReadStream', () => { throw new Error('must not read models'); });
  await Promise.all([models.ensure(), models.ensure()]);
  assert.equal(models.status().downloaded, bytes.length * 3);
  assert.equal(read.mock.callCount(), 0);
});

for (const fault of ['connection', 'sha']) {
  test(`首源${fault}失败换第二源；sha不对的文件没进入正式位置`, async t => {
    const seen = [];
    let models;
    models = fixture(t, async options => {
      seen.push(options.url);
      if (options.url.endsWith('first')) {
        if (fault === 'connection') throw Object.assign(new Error('network'), { code: 'unreachable' });
        return response(Buffer.alloc(bytes.length, 120));
      }
      assert.equal(models.ready(), false);
      assert.equal(options.headers.Range, undefined);
      return response(bytes);
    });
    await models.ensure();
    assert.equal(models.ready(), true);
    assert.equal(seen.filter(url => url.endsWith('second')).length, 3);
    for (const file of models.files) assert.deepEqual(fs.readFileSync(models.finalFor(file.name)), bytes);
  });
}

test('几个源都断：远端人话；真不可写目录：本机人话且没有路径/系统原文', { skip: process.platform === 'win32' ? 'POSIX chmod反例，Windows ACL另由平台门验证' : false }, async t => {
  const remote = fixture(t, async () => { throw Object.assign(new Error('/secret/path EACCES'), { code: 'unreachable' }); });
  await assert.rejects(remote.ensure(), error => error.code === 'model_remote_unavailable');
  const disk = fixture(t, async () => response(bytes));
  fs.chmodSync(disk.directory, 0);
  try {
    await assert.rejects(disk.ensure(), error => {
      assert.equal(error.code, 'model_disk_error');
      assert.equal(error.message.includes(disk.directory), false);
      assert.equal(error.message.includes('EACCES'), false);
      assert.notEqual(error.message, remote.status().error);
      return true;
    });
  } finally { fs.chmodSync(disk.directory, 0o700); }
});

test('半截跨后台重起续下，Range起点就是已落盘字节；换源也保留半截', async t => {
  const models = fixture(t, async () => { throw Object.assign(new Error('offline'), { code: 'unreachable' }); });
  fs.writeFileSync(models.partialFor('model.int8.onnx'), bytes.subarray(0, 7));
  await assert.rejects(models.ensure());
  assert.equal(fs.statSync(models.partialFor('model.int8.onnx')).size, 7);
  const seen = [];
  const reopened = new VoiceModels({ directory: models.directory, files: models.files, request: async options => {
    seen.push(options.headers.Range);
    const start = options.headers.Range ? Number(options.headers.Range.match(/\d+/)[0]) : 0;
    return response(bytes.subarray(start), start ? 206 : 200, start ? { 'content-range': `bytes ${start}-${bytes.length - 1}/${bytes.length}` } : {});
  } });
  await reopened.ensure();
  assert.equal(seen[0], 'bytes=7-');
  assert.equal(reopened.ready(), true);
});

test('源不收Range回200会从头写；半截超长也从头写', async t => {
  for (const partial of [bytes.subarray(0, 7), Buffer.alloc(bytes.length + 1)]) {
    let first;
    const models = fixture(t, async options => { first ??= options.headers.Range || 'none'; return response(bytes); });
    fs.writeFileSync(models.partialFor('model.int8.onnx'), partial);
    await models.ensure();
    assert.equal(first, partial.length > bytes.length ? 'none' : 'bytes=7-');
    assert.deepEqual(fs.readFileSync(models.finalFor('model.int8.onnx')), bytes);
  }
});

test('续下完成sha不对会清掉，下一源Range从头开始', async t => {
  let call = 0;
  const models = fixture(t, async options => {
    if (++call === 1) return response(Buffer.alloc(bytes.length - 7), 206, { 'content-range': `bytes 7-${bytes.length - 1}/${bytes.length}` });
    assert.equal(options.headers.Range, undefined);
    return response(bytes);
  });
  fs.writeFileSync(models.partialFor('model.int8.onnx'), bytes.subarray(0, 7));
  await models.ensure();
  assert.equal(call, 4);
});

test('下载中子进程崩了，实际下载继续且不重下，新一路能听', async t => {
  let release, calls = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const models = fixture(t, async () => { calls++; await gate; return response(bytes); });
  const worker = new Worker();
  const listener = new VoiceListener({ worker, models, settings: settings(t), modelDir: models.directory });
  listener.open({ onEvent() {} });
  listener.open({ onEvent() {} });
  worker.emit('worker-error');
  release(); await models.pending; await settle();
  const next = listener.open({ onEvent() {} }); await settle();
  assert.equal(calls, 3);
  assert.equal(worker.opens.length, 1);
  next.close();
});

test('Scribe只下载判停模型，不拉SenseVoice', async t => {
  let calls = 0;
  const models = fixture(t, async () => { calls++; return response(bytes); });
  await models.ensure({ vadOnly: true });
  assert.equal(calls, 1);
  assert.equal(models.ready(true), true);
  assert.equal(models.ready(), false);
  assert.equal(fs.existsSync(path.join(models.directory, 'model.int8.onnx')), false);
});
