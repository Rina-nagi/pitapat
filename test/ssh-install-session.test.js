const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough, Writable } = require('node:stream');
const SshInstallSession = require('../desktop/main/SshInstallSession');

function fixture() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const writes = [];
  const seen = [];
  child.stdin = new Writable({
    write(buffer, encoding, done) {
      writes.push({ length: buffer.length, done });
      child.emit('writing');
    },
    final(done) {
      done();
      setImmediate(() => child.emit('close', 0));
    },
  });
  let time = 0;
  const timers = new Map();
  const clock = {
    setTimer(callback, delay) {
      const key = Symbol();
      timers.set(key, { callback, at: time + delay });
      return key;
    },
    clearTimer(key) { timers.delete(key); },
  };
  const controller = new AbortController();
  const transport = {
    executable: 'test-ssh', args: ['-o', 'ControlPath=test-socket', '--', 'test-host'],
    target: 'test-host',
    environmentPath: 'test-path',
    spawn(executable, args, options) { seen.push({ executable, args, options }); return child; },
    terminate() { seen.push('terminate'); child.stdin.destroy(); child.emit('close', null); },
  };
  return {
    child, controller, seen, session: new SshInstallSession(transport, controller.signal, clock),
    advance(ms) {
      time += ms;
      for (const [key, timer] of timers) {
        if (timer.at <= time) { timers.delete(key); timer.callback(); }
      }
    },
    async nextWrite() {
      if (!writes.length) await once(child, 'writing');
      return writes.shift();
    },
  };
}

function bundle(t, size) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-install-send-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'input');
  fs.writeFileSync(file, Buffer.alloc(size));
  return file;
}

test('流式送包另开一条不复用主连接的 SSH、用同一个 PATH，长时间仍有字节就不收', async t => {
  const f = fixture();
  const progress = [];
  const planned = 128 * 1024;
  const sending = f.session.send('receive', bundle(t, planned), n => progress.push(n));
  f.child.stdout.write(`${SshInstallSession.receiveReady}\n`);
  let written = 0;
  while (written < planned) {
    const chunk = await f.nextWrite();
    assert.equal(progress.at(-1) ?? 0, written);
    f.advance(59_000);
    chunk.done();
    written += chunk.length;
  }
  assert.equal((await sending).code, 0);
  assert.equal(progress.at(-1), planned);
  assert.equal(f.seen.length, 1);
  const [spawn] = f.seen;
  assert.deepEqual(spawn.args, ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
    '--', 'test-host', 'receive']);
  assert.equal(spawn.executable, 'test-ssh');
  assert.equal(spawn.options.env.PATH, 'test-path');
  assert.equal(spawn.options.shell, false);
});

test('送包第 61 秒仍无已写字节时收掉已有 SSH', async t => {
  const f = fixture();
  let sent = 0;
  const sending = f.session.send('receive', bundle(t, 256), n => { sent = n; });
  f.child.stdout.write(`${SshInstallSession.receiveReady}\n`);
  const stopped = assert.rejects(sending, /60 秒没有进度/);
  await f.nextWrite();
  f.advance(59_999);
  assert.equal(f.seen.length, 1);
  f.advance(1_001);
  await stopped;
  assert.equal(sent, 0);
  assert.equal(f.seen.at(-1), 'terminate');
});

test('远处没说可以收就退出：一个字节都不送，退出码原样交回', async t => {
  const f = fixture();
  let sent = 0;
  let touched = false;
  f.child.on('writing', () => { touched = true; });
  const sending = f.session.send('receive', bundle(t, 256), n => { sent = n; });
  f.child.stdout.write('installer-receive=almost\n');
  await Promise.race([once(f.child, 'writing'), new Promise(resolve => setTimeout(resolve, 200))]);
  f.child.emit('close', 76);
  assert.equal((await sending).code, 76);
  assert.equal(sent, 0);
  assert.equal(touched, false);
  assert.deepEqual(f.seen.slice(1), []);
});

test('远处说锁已占用时不返回可用锁；拿到后以 stdin EOF 正常放锁', async () => {
  const busy = fixture();
  const rejected = busy.session.lock('lock', () => assert.fail('锁未持有'));
  busy.child.emit('close', SshInstallSession.lockBusy);
  assert.equal(await rejected, null);

  const f = fixture();
  const holding = f.session.lock('lock', () => assert.fail('不是意外掉锁'));
  f.child.stdout.write(`${SshInstallSession.lockReady}\n`);
  const lock = await holding;
  assert.equal(f.child.stdin.writableEnded, false);
  await lock.release();
  assert.equal(f.child.stdin.writableEnded, true);
  assert.equal(f.seen.length, 1);
  assert.deepEqual(f.seen[0].args, ['-o', 'ControlPath=test-socket', '--', 'test-host', 'lock']);
});

test('flock 自己报错用的退出码（73 建不了文件）不当成锁被占', async () => {
  const f = fixture();
  const rejected = f.session.lock('lock', () => assert.fail('锁未持有'));
  f.child.emit('close', 73);
  await assert.rejects(rejected, /没能打开安装锁/);
});

test('即使写出了确认，已关闭的 SSH 也不能交出安装锁', async () => {
  const f = fixture();
  const holding = f.session.lock('lock', () => assert.fail('没有拿到锁'));
  f.child.stdout.write(`${SshInstallSession.lockReady}\n`);
  f.child.emit('close', 0);
  await assert.rejects(holding, /没能打开安装锁/);
});

test('停用或退出的取消会收持锁 SSH', async () => {
  const f = fixture();
  const holding = f.session.lock('lock', () => assert.fail('已经主动取消'));
  f.child.stdout.write(`${SshInstallSession.lockReady}\n`);
  await holding;
  f.controller.abort();
  assert.equal(f.seen.at(-1), 'terminate');
});
