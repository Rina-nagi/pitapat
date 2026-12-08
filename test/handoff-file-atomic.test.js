const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeWithHeader, replaceWithHeader } = require('../src/lib/handoff-file');

const body = '# Handoff\n\n完整的交接正文\n';
const values = { sessionNumber: 2, startedAt: '2026-01-01T00:00:00Z', endedAt: '2026-01-01T00:01:00Z', recordPath: 'sessions/window.jsonl' };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-atomic-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, 'handoff.md') };
}

for (const step of ['partial-write', 'fsync', 'close', 'rename']) {
  test(`handoff body ${step} failure leaves no published fragment or temporary file`, t => {
    const f = fixture(t);
    let reached = false, closes = 0;
    const failure = Object.assign(new Error('simulated body disk failure'), { code: 'EIO' });
    const fail = () => { reached = true; throw failure; };
    const fsImpl = new Proxy(fs, { get(target, name) {
      if (name === 'writeFileSync' && step === 'partial-write') return (file, data, ...rest) => {
        const bytes = Buffer.from(data);
        fs.writeFileSync(file, bytes.subarray(0, Math.floor(bytes.length / 2)), ...rest);
        fail();
      };
      if (name === 'fsyncSync' && step === 'fsync') return fail;
      if (name === 'closeSync' && step === 'close') return fd => { closes += 1; fs.closeSync(fd); fail(); };
      if (name === 'renameSync' && step === 'rename') return fail;
      return target[name];
    } });
    assert.throws(() => writeWithHeader(fsImpl, f.file, body, values), error => error === failure);
    assert.equal(reached, true);
    if (step === 'close') assert.equal(closes, 1);
    assert.equal(fs.existsSync(f.file), false);
    assert.deepEqual(fs.readdirSync(f.dir), []);
  });
}

for (const step of ['partial-write', 'fsync', 'rename']) {
  test(`handoff header ${step} failure keeps complete body and original return contract`, t => {
    const f = fixture(t), header = `${f.file}.header`;
    let headerFd, reached = false;
    const failure = Object.assign(new Error('simulated header disk failure'), { code: 'EIO' });
    const fsImpl = new Proxy(fs, { get(target, name) {
      if (name === 'openSync') return (file, ...rest) => {
        const fd = fs.openSync(file, ...rest);
        if (file === header) headerFd = fd;
        return fd;
      };
      if (name === 'writeFileSync' && step === 'partial-write') return (file, data, ...rest) => {
        if (file === header) {
          reached = true;
          fs.writeFileSync(file, Buffer.from(data).subarray(0, 5), ...rest);
          throw failure;
        }
        return fs.writeFileSync(file, data, ...rest);
      };
      if (name === 'fsyncSync' && step === 'fsync') return fd => {
        if (fd === headerFd) { reached = true; throw failure; }
        return fs.fsyncSync(fd);
      };
      if (name === 'renameSync' && step === 'rename') return (from, to) => {
        if (from === header) { reached = true; throw failure; }
        return fs.renameSync(from, to);
      };
      return target[name];
    } });
    const result = writeWithHeader(fsImpl, f.file, body, values);
    assert.equal(reached, true);
    assert.deepEqual(result, { handoff: body, error: failure });
    assert.deepEqual(fs.readFileSync(f.file), Buffer.from(body));
    assert.deepEqual(fs.readdirSync(f.dir), ['handoff.md']);
  });
}

test('handoff body and header are flushed with writable handles before publication', t => {
  const f = fixture(t), opened = new Map(), flushed = new Set(), names = [];
  const fsImpl = new Proxy(fs, { get(target, name) {
    if (name === 'openSync') return (file, flags, ...rest) => {
      assert.ok(flags.includes('+') || flags.includes('w'), 'flush handle must be writable');
      const fd = fs.openSync(file, flags, ...rest);
      opened.set(fd, file); names.push(file); return fd;
    };
    if (name === 'fsyncSync') return fd => {
      assert.equal(fs.fstatSync(fd).isDirectory(), false);
      flushed.add(opened.get(fd)); return fs.fsyncSync(fd);
    };
    if (name === 'renameSync') return (from, to) => {
      assert.ok(flushed.has(from)); assert.equal(to, f.file); assert.equal(path.dirname(from), f.dir);
      return fs.renameSync(from, to);
    };
    return target[name];
  } });
  const result = writeWithHeader(fsImpl, f.file, body, values);
  assert.equal(result.error, null);
  assert.ok(result.handoff.startsWith('> 会话 2 · '));
  assert.ok(result.handoff.endsWith(body));
  assert.deepEqual(fs.readFileSync(f.file), Buffer.from(result.handoff));
  assert.equal(names.length, 2);
  assert.equal(names[0].endsWith('.header'), false);
  assert.equal(names[1], `${f.file}.header`);
  assert.deepEqual(fs.readdirSync(f.dir), ['handoff.md']);
});

test('standalone header replacement fsync failure preserves the exact previous body', t => {
  const f = fixture(t), error = Object.assign(new Error('flush failed'), { code: 'EIO' });
  fs.writeFileSync(f.file, body);
  const fsImpl = new Proxy(fs, { get(target, name) { return name === 'fsyncSync' ? () => { throw error; } : target[name]; } });
  assert.deepEqual(replaceWithHeader(fsImpl, f.file, body, values), { handoff: body, error });
  assert.deepEqual(fs.readFileSync(f.file), Buffer.from(body));
  assert.deepEqual(fs.readdirSync(f.dir), ['handoff.md']);
});
