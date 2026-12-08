const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Writable, PassThrough } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const RemoteBackendInstaller = require('../desktop/main/RemoteBackendInstaller');
const SshInstallSession = require('../desktop/main/SshInstallSession');
const serverBundle = require('../desktop/main/serverBundle');

function commandKind(command) {
  const markers = [
    ['inspect', 'mark probe 1'], ['lock', 'exec flock -n'], ['linger', 'loginctl enable-linger'], ['owner', 'require_owner "$1" "$2"'],
    ['cleanup', 'expected_owner=$3'], ['promote', 'mv -T -- "$source"'],
    ['prepare', 'for item in "$incoming/$1-"'], ['send', 'exec cat >"$file"'], ['finalize', 'readback=$(sha256sum'],
    ['unpack', 'tar --no-same-owner'], ['pid', 'head -c 32769 -- "$HOME/.config/mousecrew/server.json"'],
    ['failure', 'journalctl --user'],
  ];
  if (command.includes('service "$action"')) return command.endsWith("'1.0.0' '/fixture' 'install' 'app:written'") ? 'rollback' : 'start';
  return markers.find(([, marker]) => command.includes(marker))?.[0];
}

function fixture(t, stopAt) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'install-cycle-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const names = serverBundle.forVersion('2.0.0');
  const bundle = { names, file: path.join(directory, names.archive), manifest: { name: names.name, version: names.version,
    platform: names.platform, arch: names.arch, node: '22.0.0', pi: '1.0.0', commit: 'fixture',
    size: stopAt === 'progress' ? 256 * 1024 : 20, unpackedSize: 100, sha256: '0'.repeat(64) } };
  fs.writeFileSync(bundle.file, Buffer.alloc(bundle.manifest.size));
  let current = true;
  let version = '1.0.0';
  let announce;
  const reached = new Promise(resolve => { announce = resolve; });
  const commands = [];
  const bytes = [];
  let notifications = 0;
  let time = 0;
  const children = new Map();
  const closeChild = (child, code) => {
    if (!children.delete(child)) return;
    child.stdin.destroy();
    child.emit('close', code);
  };
  const snapshot = { probe: '1', system: 'Linux x86_64', libc: 'glibc 2.28', manager: 'running', missing: '',
    user: 'test', linger: stopAt === 'linger-read-error' ? 'Linger=no' : 'Linger=yes',
    path: '/fixture', root: '/fixture/root', realRoot: '/fixture/root',
    freeKb: '1000000', owner: 'app', version: '1.0.0', ownerStamp: 'app:before' };
  const transport = {
    executable: 'fixture-ssh', args: [], target: 'fixture-host', environmentPath: '/fixture', isCurrent: () => current,
    spawn(_executable, args) {
      const command = args.at(-1);
      const kind = commandKind(command);
      assert.ok(kind, command);
      commands.push(kind);
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new Writable({
        write(_data, _encoding, done) {
          if (kind === 'send' && stopAt === 'send') { announce(); return; }
          if (kind === 'send' && stopAt === 'progress') time += 60_000;
          done();
        },
        final(done) { done(); queueMicrotask(() => closeChild(child, 0)); },
      });
      children.set(child, kind);
      queueMicrotask(() => {
        if (!children.has(child)) return;
        if (kind === 'send' && stopAt === 'elsewhere') { closeChild(child, 76); return; }
        if (kind === 'send') { child.stdout.write(`${SshInstallSession.receiveReady}\n`); return; }
        if (kind === stopAt) { announce(); return; }
        if (kind === 'lock') { child.stdout.write(`${SshInstallSession.lockReady}\n`); return; }
        if (kind === 'inspect') child.stdout.write(Object.entries(snapshot).flat().concat('').join('\0'));
        if (kind === 'linger') { child.emit('error', new Error('linger command is unavailable')); closeChild(child, null); return; }
        if (kind === 'unpack') child.stdout.write(JSON.stringify(bundle.manifest));
        if (kind === 'pid') child.stdout.write('2121\0{"pid":2121}');
        if (kind === 'start') { version = '2.0.0'; child.stdout.write('app:written\n'); }
        closeChild(child, 0);
      });
      return child;
    },
    terminate: child => closeChild(child, null),
  };
  const connection = {
    id: 'fixture', device: () => ({ state: current ? 'ready' : 'offline', version }), installationTransport: () => transport,
    async retry() {
      if (stopAt === 'verify') { announce(); return new Promise(() => {}); }
      if (stopAt === 'rollback') throw new Error('readback failed');
    },
  };
  const installer = new RemoteBackendInstaller({ appVersion: '2.0.0', cache: { async get() { return bundle; } },
    onProgress: event => bytes.push({ event, notifications, time }), now: () => time });
  t.after(() => installer.close());
  const observe = () => installer.observe(connection, () => { notifications++; });
  return { installer, connection, observe, commands, children, reached, bytes,
    disconnect() { current = false; observe(); },
    state: () => installer.state(connection.id, connection.device().state) };
}

test('送包三分钟，字节照报，不增加设备状态通知', async t => {
  const f = fixture(t, 'progress');
  f.observe();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await f.installer.request(f.connection, 'upgrade'), { ok: true, reason: null });
  assert.ok(f.bytes.length > 1);
  assert.ok(f.bytes.at(-1).time - f.bytes[0].time >= 180_000);
  assert.equal(new Set(f.bytes.map(row => row.notifications)).size, 1);
  assert.ok(f.bytes.every(row => row.event.step === 'send' && row.event.total === 256 * 1024));
  assert.equal(f.bytes.at(-1).event.bytes, 256 * 1024);
});

test('送包那条连到的不是拿锁那台：一个字节不送、说原因、锁照放', async t => {
  const f = fixture(t, 'elsewhere');
  f.observe();
  await new Promise(resolve => setImmediate(resolve));
  const reply = await f.installer.request(f.connection, 'upgrade');
  assert.equal(reply.ok, false);
  assert.match(reply.reason, /^送包没有完成：送包那条连接核不出连到的是拿着安装锁的那台机器，什么都没写，安装停下了。$/);
  assert.equal(f.bytes.some(row => row.event.bytes > 0), false);
  assert.deepEqual(f.commands.slice(f.commands.indexOf('send')), ['send', 'inspect']);
  assert.equal(f.children.size, 0);
});

test('试开 linger 后读回命令失败，也照样安装', async t => {
  const f = fixture(t, 'linger-read-error');
  f.observe();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await f.installer.request(f.connection, 'upgrade'), { ok: true, reason: null });
  assert.ok(f.commands.indexOf('linger') >= 0);
  assert.ok(f.commands.indexOf('start') > f.commands.indexOf('linger'));
});

const cells = [
  ['lock', 'send', '送包'], ['send', 'send', '送包'], ['unpack', 'unpack', '解包'],
  ['start', 'start', '安装'], ['verify', 'verify', '核对'], ['rollback', 'rollback', '换回'], ['cleanup', 'cleanup', '清理'],
];

for (const [operation, step, label] of cells) {
  for (const leave of ['停用或删除', '换连接批次', '退出']) {
    test(`安装中断表 · ${operation} × ${leave}：收锁和在途命令，报断在${label}`, { timeout: 4000 }, async t => {
      const f = fixture(t, operation);
      f.observe();
      await new Promise(resolve => setImmediate(resolve));
      const pending = f.installer.request(f.connection, 'upgrade');
      await f.reached;
      assert.equal(f.state().progress.step, step);
      assert.ok([...f.children.values()].includes('lock'));
      const before = f.commands.slice();
      assert.match((await f.installer.request(f.connection, 'upgrade')).reason, /正在装后台/);
      assert.deepEqual(f.commands, before);
      if (leave === '退出') await f.installer.close();
      else if (leave === '停用或删除') await f.installer.cancel(f.connection.id);
      else f.disconnect();
      const reply = await pending;
      assert.equal(reply.ok, false);
      assert.match(reply.reason, new RegExp(`${label}没有完成`));
      assert.deepEqual(f.commands, before);
      assert.equal(f.children.size, 0);
      assert.equal(f.state().progress, null);
    });
  }
}
