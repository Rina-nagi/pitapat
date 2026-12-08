const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const vm = require('node:vm');
const AvatarImageConverter = require('../desktop/main/AvatarImageConverter');
const perms = require('./permission-fixture');
const { readPid } = require('./read-pid');

const fixtures = path.join(__dirname, 'fixtures', 'avatar-image');
const mac = { skip: process.platform !== 'darwin' && 'requires macOS /usr/bin/sips' };
const sample = name => fs.readFileSync(path.join(fixtures, name));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-converter-test-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  return root;
}
function clean(root) {
  assert.deepEqual(fs.readdirSync(root).filter(name => name.startsWith('mousecrew-avatar-')), [], 'all conversion directories removed');
}
function failure(reply, code = 'avatar_unreadable') {
  assert.equal(reply.ok, false);
  assert.equal(reply.error.code, code);
  assert.doesNotMatch(JSON.stringify(reply), /\/|sips|ENOENT|EACCES|Error:/);
}
function png(bytes) {
  assert.equal(Buffer.from(bytes).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
}
function chunks(bytes) {
  const types = [];
  for (let offset = 8; offset < bytes.length; offset += bytes.readUInt32BE(offset) + 12) types.push(bytes.toString('ascii', offset + 4, offset + 8));
  return types;
}

test('preload forwards image bytes and edge unchanged through dedicated IPC', async () => {
  const calls = []; let api;
  const source = fs.readFileSync(path.join(__dirname, '../desktop/preload/index.js'), 'utf8');
  vm.runInNewContext(source, { require: name => {
    assert.equal(name, 'electron');
    return { contextBridge: { exposeInMainWorld(_name, value) { api = value; } }, ipcRenderer: { invoke(...args) { calls.push(args); return { ok: false, error: { code: 'avatar_unreadable' } }; } } };
  } });
  const bytes = new Uint8Array([1, 2]);
  assert.equal((await api.convertAvatarImage(bytes, 2048)).ok, false);
  assert.deepEqual(calls, [['avatar:convert-image', bytes, 2048]]);
});

test('invalid inputs and non-Mac platforms never start sips or create temporary directories', async t => {
  const root = temporaryRoot(t), marker = path.join(root, 'spawned'), executable = path.join(root, 'must-not-run');
  fs.writeFileSync(executable, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started');\n`, { mode: 0o700 });
  const converter = new AvatarImageConverter({ platform: 'darwin', temporaryRoot: root, executable });
  for (const bytes of [null, undefined, 'bytes', [1, 2], {}, new Uint16Array([1]), new Uint8Array(), new ArrayBuffer(0), new Uint8Array(50 * 1024 * 1024 + 1)]) {
    failure(await converter.convert(bytes, 2048), 'avatar_invalid_input'); clean(root);
  }
  for (const edge of [null, undefined, 0, -1, 1.5, NaN, Infinity, '2048', 8193]) {
    failure(await converter.convert(new Uint8Array([1]), edge), 'avatar_invalid_input'); clean(root);
  }
  for (const platform of ['linux', 'win32']) {
    failure(await new AvatarImageConverter({ platform, temporaryRoot: root, executable }).convert(sample('small.heic'), 2048), 'avatar_format_unsupported'); clean(root);
  }
  assert.equal(fs.existsSync(marker), false);
});

for (const name of ['small.heic', 'small.tiff', 'rot6.heic', 'rot6.tiff']) {
  test(`real sips converts ${name} to PNG, retains orientation and cleans its directory`, mac, async t => {
    const root = temporaryRoot(t);
    const converter = new AvatarImageConverter({ temporaryRoot: root });
    const result = await converter.convert(sample(name), 2048);
    assert.equal(result.ok, true); png(result.value);
    if (name.startsWith('rot6')) assert.ok(chunks(result.value).includes('eXIf'));
    else assert.deepEqual(png(result.value), [160, 120]);
    clean(root);
  });
}

test('real sips resizes only the converted PNG, returns a 2048 longest edge and accepts ArrayBuffer', mac, async t => {
  const root = temporaryRoot(t), input = path.join(root, 'large.png');
  execFileSync('/usr/bin/sips', ['-s', 'format', 'png', path.join(fixtures, 'small.heic'), '-z', '2400', '3200', '--out', input], { stdio: 'ignore' });
  const bytes = fs.readFileSync(input);
  const converter = new AvatarImageConverter({ temporaryRoot: root });
  const result = await converter.convert(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), 2048);
  assert.equal(result.ok, true);
  assert.deepEqual(png(result.value), [2048, 1536]); clean(root);
});

for (const name of ['truncated.heic', 'not-an-image.heic']) {
  test(`real sips rejects ${name} without leaking native errors and cleans its directory`, mac, async t => {
    const root = temporaryRoot(t);
    failure(await new AvatarImageConverter({ temporaryRoot: root }).convert(sample(name), 64));
    clean(root);
  });
}

test('real filesystem and spawn failures are sanitized and cleaned', mac, async t => {
  const root = temporaryRoot(t), locked = path.join(root, 'locked');
  fs.mkdirSync(locked, { mode: 0o500 });
  perms.restricted(locked, 0o500);
  t.after(() => { if (fs.existsSync(locked)) fs.chmodSync(locked, 0o700); });
  failure(await new AvatarImageConverter({ temporaryRoot: locked }).convert(sample('small.heic'), 2048));
  clean(locked);
  failure(await new AvatarImageConverter({ temporaryRoot: root, executable: path.join(root, 'missing-sips') }).convert(sample('small.heic'), 2048));
  clean(root);
  const noOutput = path.join(root, 'no-output');
  fs.writeFileSync(noOutput, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  failure(await new AvatarImageConverter({ temporaryRoot: root, executable: noOutput }).convert(sample('small.heic'), 2048));
  clean(root);
});

test('concurrent conversions own separate directories, including a failed peer', mac, async t => {
  const root = temporaryRoot(t), converter = new AvatarImageConverter({ temporaryRoot: root });
  const results = await Promise.all(['small.heic', 'truncated.heic', 'small.tiff'].map(name => converter.convert(sample(name), 64)));
  assert.equal(results[0].ok, true); failure(results[1]); assert.equal(results[2].ok, true);
  assert.deepEqual(png(results[0].value), [64, 48]); assert.deepEqual(png(results[2].value), [64, 48]); clean(root);
});

for (const stage of ['write', 'convert', 'resize', 'read']) for (const outcome of ['error', 'timeout']) {
  test(`${stage} ${outcome} settles once and cleans only after I/O and child exit`, async () => {
    const { EventEmitter } = require('node:events');
    const events = []; let expire;
    const bytes = Buffer.alloc(24); bytes.writeUInt32BE(stage === 'resize' ? 4096 : 160, 16); bytes.writeUInt32BE(120, 20);
    const io = async name => {
      events.push(name);
      if (name === stage) {
        if (outcome === 'timeout') expire();
        throw new Error('/private/native-operation');
      }
    };
    const filesystem = {
      async mkdtemp() { events.push('directory'); return '/fixture/owned'; },
      async writeFile() { await io('write'); },
      async readFile() { await io('read'); return bytes; },
      async rm(directory) { assert.equal(directory, '/fixture/owned'); events.push('clean'); },
    };
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../desktop/main/AvatarImageConverter.js'), 'utf8'), {
      module, Uint8Array, ArrayBuffer, AbortController, process,
      setTimeout(fn, ms) { assert.equal(ms, 30_000); expire = fn; return 1; }, clearTimeout() { events.push('clear-timer'); },
      require(name) {
        if (name === 'node:fs/promises') return filesystem;
        if (name !== 'node:child_process') return require(name);
        return { spawn(_file, args) {
          const name = args[0] === '-Z' ? 'resize' : 'convert', child = new EventEmitter();
          events.push(name);
          child.kill = signal => { assert.equal(signal, 'SIGKILL'); events.push('kill'); setImmediate(() => { events.push('exit'); child.emit('close', null); }); };
          setImmediate(() => {
            if (name === stage && outcome === 'timeout') expire();
            else { events.push('exit'); child.emit('close', name === stage ? 13 : 0); }
          });
          return child;
        } };
      },
    });
    failure(await new module.exports({ platform: 'darwin' }).convert(new Uint8Array([1]), 2048));
    assert.equal(events.at(-1), 'clean');
    assert.equal(events.filter(value => value === 'clean').length, 1);
    if (stage === 'write') assert.ok(!events.includes('convert'));
    if (stage === 'convert') assert.ok(!events.includes('read'));
    if (['convert', 'resize'].includes(stage) && outcome === 'timeout') {
      assert.equal(events.filter(value => value === 'kill').length, 1);
      assert.ok(events.lastIndexOf('exit') > events.indexOf('kill'));
      assert.ok(events.indexOf('clean') > events.lastIndexOf('exit'));
    }
  });
}

test('deadline kills a started sips, waits for exit, sanitizes error and cleans its directory', mac, async t => {
  const root = temporaryRoot(t), marker = path.join(root, 'pid'), executable = path.join(root, 'sleeping-sips');
  fs.writeFileSync(executable, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid) + '\\n');\nsetInterval(() => {}, 1000);\n`, { mode: 0o700 });
  const converter = new AvatarImageConverter({ temporaryRoot: root, executable, timeoutMs: 2500 });
  const waiting = converter.convert(sample('small.heic'), 2048);
  let pid;
  t.after(async () => { if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} } await waiting; });
  const startDeadline = Date.now() + 2000;
  while (!fs.existsSync(marker) && Date.now() < startDeadline) await delay(20);
  assert.equal(fs.existsSync(marker), true, 'fake sips reports it has started');
  pid = await readPid(marker, 'fake sips pid never became readable');
  const started = Date.now();
  const reply = await Promise.race([waiting, delay(5000).then(() => { throw new Error('conversion deadline missing'); })]);
  assert.ok(Date.now() - started < 4000, 'deadline is bounded after the child reports ready');
  failure(reply);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'reply follows child exit');
  clean(root);
});
