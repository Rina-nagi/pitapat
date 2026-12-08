const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const linuxFixture = require('./fixtures/remote-install-linux');
const RemoteInstallTarget = require('../desktop/main/RemoteInstallTarget');
const SshInstallSession = require('../desktop/main/SshInstallSession');
const remoteInstallProbe = require('../desktop/main/remoteInstallProbe');
const remoteInstallStorage = require('../desktop/main/remoteInstallStorage');
const serverBundle = require('../desktop/main/serverBundle');
const verifyRemoteInstall = require('../desktop/main/verifyRemoteInstall');

const linux = { skip: process.platform !== 'linux' && '需要 Linux 的 tar、flock、sha256sum、readlink' };

function interruptReceive(f) {
  const spawn = f.transport.spawn;
  f.transport.spawn = (file, args, options) => spawn(file, args.map(command => {
    if (!command.includes('exec cat >"$file"')) return command;
    return command.replace('exec cat >"$file"', 'head -c 12 >"$file"; exit 23');
  }), options);
  return () => { f.transport.spawn = spawn; };
}

function assertPartial(f, archive) {
  const incoming = path.join(f.remoteRoot, 'incoming');
  const entries = fs.readdirSync(incoming).filter(name => name.startsWith(`${archive}.`));
  assert.equal(entries.length, 1);
  assert.equal(fs.statSync(path.join(incoming, entries[0])).size, 12);
  return path.join(incoming, entries[0]);
}

async function loggedRound(t, f, version, action) {
  const offset = f.readbacks.length;
  const { result, steps, snapshots } = await f.run(version, action);
  const signal = new AbortController().signal;
  const session = new SshInstallSession(f.transport, signal);
  const observed = await remoteInstallProbe(session);
  const target = new RemoteInstallTarget(session, observed, signal);
  const actualPidMatches = await target.pidMatches();
  t.diagnostic(JSON.stringify({ version, action, steps, result, readback: f.readbacks.slice(offset),
    detected: { kind: observed.kind, version: observed.version, linger: observed.linger }, actualPidMatches }));
  return { result, steps, snapshots, observed, actualPidMatches };
}

test('Linux 现场：none 装上 → 升新版 → 坏版先读失败记录再换回，真 tar、flock、sha256sum', linux, async t => {
  const f = await linuxFixture(t);
  for (const version of ['1.0.0', '1.1.0', '1.2.0']) f.bundle(version);
  const first = await loggedRound(t, f, '1.0.0', 'install');
  assert.equal(first.snapshots[0].kind, 'none');
  assert.equal(first.result.ok, true);
  assert.equal(first.observed.version, '1.0.0');
  assert.equal(first.actualPidMatches, true);
  assert.equal(first.snapshots.at(-1).linger, false);
  assert.match(first.snapshots.at(-1).lingerCommand, /^sudo loginctl enable-linger /);
  assert.ok(f.trace().includes('enable-linger'));
  const stale = path.join(f.versions, '0.9.0');
  const notVersion = path.join(f.versions, 'keep-not-a-version');
  const abandoned = path.join(f.versions, '.unpack-0.8.0-123a');
  for (const folder of [stale, notVersion, abandoned]) fs.mkdirSync(folder);
  const incoming = path.join(f.remoteRoot, 'incoming');
  const otherArchive = serverBundle.forVersion('0.9.0').archive.replace('linux', 'darwin');
  fs.writeFileSync(path.join(incoming, otherArchive), 'keep');
  fs.writeFileSync(path.join(incoming, serverBundle.forVersion('0.9.0').archive), 'prior');
  const second = await loggedRound(t, f, '1.1.0', 'upgrade');
  assert.equal(second.result.ok, true);
  assert.equal(second.observed.version, '1.1.0');
  assert.equal(second.actualPidMatches, true);
  assert.deepEqual(fs.readdirSync(f.versions).sort(), ['1.0.0', '1.1.0', 'keep-not-a-version']);
  assert.deepEqual(fs.readdirSync(incoming), [otherArchive]);
  f.bad('1.2.0');
  const third = await loggedRound(t, f, '1.2.0', 'upgrade');
  assert.equal(third.result.ok, false);
  assert.match(third.result.text, /fixture port failed.*已换回 1\.1\.0 并核对通过/);
  assert.equal(third.observed.version, '1.1.0');
  assert.equal(third.actualPidMatches, true);
  assert.deepEqual(f.trace().slice(-5), ['enable-linger', 'install 1.2.0', 'diagnostic systemctl', 'diagnostic journal', 'install 1.1.0']);
  assert.deepEqual(fs.readdirSync(f.versions).sort(), ['1.0.0', '1.1.0', '1.2.0', 'keep-not-a-version']);
  assert.deepEqual(fs.readdirSync(incoming).sort(), [serverBundle.forVersion('1.2.0').archive, otherArchive].sort());
  assert.equal(fs.readFileSync(path.join(f.data, 'keep.json'), 'utf8'), 'untouched');
});

test('Linux 第一版没有通过读回：先诊断、卸服务，保留版本文件', linux, async t => {
  const f = await linuxFixture(t);
  f.bundle('1.0.0');
  f.bad('1.0.0');
  const result = await loggedRound(t, f, '1.0.0', 'install');
  assert.equal(result.result.ok, false);
  assert.match(result.result.text, /fixture port failed.*已卸掉新服务/);
  assert.equal(result.observed.kind, 'none');
  assert.equal(fs.existsSync(f.unit), false);
  assert.deepEqual(fs.readdirSync(f.versions), ['1.0.0']);
  assert.deepEqual(f.trace().slice(-4), ['install 1.0.0', 'diagnostic systemctl', 'diagnostic journal', 'uninstall 1.0.0']);
});

test('Linux CLI 没写出单元就失败，不假定这趟有可卸的服务', linux, async t => {
  const f = await linuxFixture(t);
  f.bundle('1.0.0');
  fs.writeFileSync(path.join(f.root, 'refuse-write'), '');
  const { result } = await f.run('1.0.0', 'install', { verify: async () => false });
  assert.equal(result.ok, false);
  assert.match(result.text, /不能确认服务是这次写入的.*没有换回或卸载/);
  assert.equal(fs.existsSync(f.unit), false);
  assert.deepEqual(f.trace().slice(-3), ['install 1.0.0', 'diagnostic systemctl', 'diagnostic journal']);
});

const selfUnit = '[Service]\nExecStart=/usr/bin/node /srv/self/mousecrew-server.js run\n';

function beforeRemoteCommand(f, marker, change) {
  const spawn = f.transport.spawn;
  f.transport.spawn = (file, args, options) => {
    if (args.at(-1).includes(marker)) change();
    return spawn(file, args, options);
  };
}

test('Linux 准备传包前用户接管，不删此前的半包', linux, async t => {
  const f = await linuxFixture(t);
  const bundle = f.bundle('1.0.0');
  const incoming = path.join(f.remoteRoot, 'incoming');
  const stale = `${bundle.names.archive}.aabb`;
  fs.mkdirSync(incoming, { recursive: true });
  fs.writeFileSync(path.join(incoming, stale), 'prior transfer');
  beforeRemoteCommand(f, 'for item in "$incoming/$1-"', () => fs.writeFileSync(f.unit, selfUnit));
  await assert.rejects(f.run('1.0.0', 'install'), /归属变了或读不准/);
  assert.deepEqual(fs.readdirSync(incoming), [stale]);
  assert.equal(fs.readFileSync(path.join(incoming, stale), 'utf8'), 'prior transfer');
  assert.deepEqual(f.trace(), []);
});

test('Linux 接收命令开始时归属读不准，不创建半包', linux, async t => {
  const f = await linuxFixture(t);
  f.bundle('1.0.0');
  beforeRemoteCommand(f, 'exec cat >"$file"', () => f.effective({}));
  await assert.rejects(f.run('1.0.0', 'install'), /归属变了或读不准/);
  assert.deepEqual(fs.readdirSync(path.join(f.remoteRoot, 'incoming')), []);
  assert.equal(fs.existsSync(f.versions), false);
  assert.deepEqual(f.trace(), []);
});

test('Linux 送包后用户接管同名单元，半包不改名、不解包、不动用户服务', linux, async t => {
  const f = await linuxFixture(t);
  const bundle = f.bundle('1.0.0');
  const incoming = path.join(f.remoteRoot, 'incoming');
  let partial;
  beforeRemoteCommand(f, 'readback=$(sha256sum', () => {
    const entries = fs.readdirSync(incoming);
    assert.equal(entries.length, 1);
    [partial] = entries;
    assert.ok(partial.startsWith(`${bundle.names.archive}.`));
    fs.writeFileSync(f.unit, selfUnit);
  });
  await assert.rejects(f.run('1.0.0', 'install'), /归属变了或读不准/);
  assert.deepEqual(fs.readdirSync(incoming), [partial]);
  assert.deepEqual(fs.readFileSync(path.join(incoming, partial)), fs.readFileSync(bundle.file));
  assert.equal(fs.readFileSync(f.unit, 'utf8'), selfUnit);
  assert.equal(fs.existsSync(f.versions), false);
  assert.deepEqual(f.trace(), []);
});

test('Linux 解包命令开始时归属读不准，不创建版本根、不安装', linux, async t => {
  const f = await linuxFixture(t);
  const bundle = f.bundle('1.0.0');
  beforeRemoteCommand(f, 'tar --no-same-owner', () => f.effective({}));
  await assert.rejects(f.run('1.0.0', 'install'), /归属变了或读不准/);
  const incoming = path.join(f.remoteRoot, 'incoming');
  assert.deepEqual(fs.readdirSync(incoming), [bundle.names.archive]);
  assert.deepEqual(fs.readFileSync(path.join(incoming, bundle.names.archive)), fs.readFileSync(bundle.file));
  assert.equal(fs.existsSync(f.versions), false);
  assert.deepEqual(f.trace(), []);
});

test('Linux 落包以后管理器归属读不到，远端 start 命令仍不执行安装', linux, async t => {
  const f = await linuxFixture(t);
  f.bundle('1.0.0');
  beforeRemoteCommand(f, 'service "$action"', () => f.effective({}));
  await assert.rejects(f.run('1.0.0', 'install'), /归属变了或读不准/);
  assert.equal(fs.existsSync(f.unit), false);
  assert.ok(fs.existsSync(path.join(f.versions, '1.0.0', 'BUNDLE.json')));
  assert.ok(!f.trace().some(line => line.startsWith('install ')));
});

for (const first of [true, false]) {
  test(`Linux ${first ? '首装卸载' : '升级换回'}前同名单元换了，即使内容一样也不碰`, linux, async t => {
    const f = await linuxFixture(t);
    f.bundle('1.0.0');
    if (!first) assert.equal((await f.run('1.0.0', 'install')).result.ok, true);
    const goal = first ? '1.0.0' : '2.0.0';
    if (!first) f.bundle(goal);
    f.bad(goal);
    let replacement;
    const verify = async () => {
      replacement = fs.readFileSync(f.unit);
      const next = `${f.unit}.next`;
      fs.writeFileSync(next, replacement);
      fs.renameSync(next, f.unit);
      return false;
    };
    const { result } = await f.run(goal, first ? 'install' : 'upgrade', { verify });
    assert.equal(result.ok, false);
    assert.match(result.text, /fixture port failed.*归属变了或读不准.*没有换回或卸载/);
    assert.deepEqual(fs.readFileSync(f.unit), replacement);
    assert.deepEqual(f.trace().filter(line => /^(un)?install /.test(line)), first ? ['install 1.0.0'] : ['install 1.0.0', 'install 2.0.0']);
    assert.deepEqual(fs.readdirSync(f.versions).sort(), first ? ['1.0.0'] : ['1.0.0', '2.0.0']);
  });
}

test('Linux 核对通过后用户接管同名单元，不删旧版也不声称成功', linux, async t => {
  const f = await linuxFixture(t);
  f.bundle('1.0.0');
  const verify = async (target, connection, goal, signal) => {
    const verified = await verifyRemoteInstall(target, connection, goal, signal, 2300);
    assert.equal(verified, true);
    fs.mkdirSync(path.join(f.versions, '0.9.0'));
    fs.writeFileSync(f.unit, selfUnit);
    return verified;
  };
  const { result } = await f.run('1.0.0', 'install', { verify });
  assert.deepEqual([result.ok, result.step], [false, 'cleanup']);
  assert.match(result.text, /归属变了或读不准.*没有删除任何版本/);
  assert.equal(fs.readFileSync(f.unit, 'utf8'), selfUnit);
  assert.deepEqual(fs.readdirSync(f.versions).sort(), ['0.9.0', '1.0.0']);
});

test('Linux 磁盘不够时不拿锁、不送包，显示确切缺口', linux, async t => {
  const f = await linuxFixture(t);
  f.bundle('1.0.0');
  const df = path.join(f.root, 'bin', 'df');
  fs.writeFileSync(df, '#!/bin/sh\nprintf "head\\nvolume 0 0 1 0 mount\\n"\n', { mode: 0o700 });
  await assert.rejects(f.run('1.0.0', 'install'), /远处磁盘空间不够，还差 65 MiB/);
  assert.equal(fs.existsSync(f.remoteRoot), false);
});

test('Linux 同版重装不取包，两版都没通过核对时不删任何版本', linux, async t => {
  const f = await linuxFixture(t);
  f.bundle('1.0.0');
  f.bundle('1.1.0');
  assert.equal((await f.run('1.0.0', 'install')).result.ok, true);
  assert.equal((await f.run('1.1.0', 'upgrade')).result.ok, true);
  fs.mkdirSync(path.join(f.versions, '0.9.0'));
  fs.mkdirSync(path.join(f.versions, 'zzz-not-version'));
  fs.unlinkSync(path.join(f.root, 'health'));
  await f.connection.retry();
  f.bad('1.1.0', '1.0.0');
  const attempt = await f.run('1.1.0', 'install', { cache: { get() { assert.fail('同版重装不取包'); } } });
  assert.deepEqual(attempt.steps, ['inspect', 'start', 'start', 'verify', 'rollback']);
  assert.equal(attempt.result.ok, false);
  assert.equal(attempt.result.step, 'rollback');
  assert.match(attempt.result.text, /1\.1\.0 未通过.*换回 1\.0\.0 后也未通过.*没有删除任何版本/);
  assert.deepEqual(fs.readdirSync(f.versions).sort(), ['0.9.0', '1.0.0', '1.1.0', 'zzz-not-version']);
});

test('Linux 没拿到锁、不合格的包、远端指纹错误不安装；留下的传包半成品由下次送包清', linux, async t => {
  const f = await linuxFixture(t);
  const bundle = f.bundle('1.0.0', { extraTop: true });
  const signal = new AbortController().signal;
  const session = new SshInstallSession(f.transport, signal);
  const data = await remoteInstallProbe(session);
  const target = new RemoteInstallTarget(session, data, signal);
  const lock = await target.lock(() => assert.fail('lock lost'));
  assert.ok(lock);
  try {
    await assert.rejects(f.run('1.0.0', 'install'), /另一台电脑正在给这台装/);
    assert.equal(fs.existsSync(path.join(f.remoteRoot, 'incoming')), false);
  } finally { await lock.release(); }
  const resume = interruptReceive(f);
  try {
    await assert.rejects(f.run('1.0.0', 'install'), /后台包没有送完整|送包中断/);
  } finally { resume(); }
  const partial = assertPartial(f, bundle.names.archive);
  assert.equal(fs.existsSync(f.unit), false);
  const changed = { ...bundle, manifest: { ...bundle.manifest, sha256: '0'.repeat(64) } };
  await assert.rejects(f.run('1.0.0', 'install', { cache: { get: async () => changed } }), /指纹不同/);
  assert.equal(fs.existsSync(partial), false);
  assert.deepEqual(fs.readdirSync(path.join(f.remoteRoot, 'incoming')), []);
  await assert.rejects(f.run('1.0.0', 'install'), /包里的文件夹不对/);
  assert.deepEqual(fs.readdirSync(f.versions), []);
  assert.equal(fs.existsSync(f.unit), false);
  f.bundle('1.1.0', { embedded: { version: '1.0.0' } });
  await assert.rejects(f.run('1.1.0', 'install'), /清单与这一版本不符/);
  assert.deepEqual(fs.readdirSync(f.versions), []);
  assert.equal(fs.existsSync(f.unit), false);
});

test('Linux 送包那条连到另一台（那台正被别人装着）、或本次的锁已经放了：两边都不写，说原因', linux, async t => {
  const f = await linuxFixture(t);
  const bundle = f.bundle('1.0.0');
  const signal = new AbortController().signal;
  const session = new SshInstallSession(f.transport, signal);
  const data = await remoteInstallProbe(session);
  const target = new RemoteInstallTarget(session, data, signal);
  const other = path.join(f.root, 'machine-b', 'server');
  fs.mkdirSync(path.join(other, 'incoming'), { recursive: true });
  const otherRun = await new RemoteInstallTarget(session, { ...data, root: other, realRoot: other }, signal)
    .lock(() => assert.fail('machine b lock lost'));
  assert.ok(otherRun);
  const spawn = f.transport.spawn;
  f.transport.spawn = (file, args, options) => spawn(file, args.includes('ControlPath=none')
    ? args.map(word => word.replaceAll(f.remoteRoot, other)) : args, options);
  const lock = await target.lock(() => assert.fail('lock lost'));
  assert.ok(lock);
  try {
    await assert.rejects(target.send(bundle, () => {}), /核不出连到的是拿着安装锁的那台机器，什么都没写/);
  } finally {
    f.transport.spawn = spawn;
    await lock.release();
    await otherRun.release();
  }
  assert.deepEqual(fs.readdirSync(path.join(other, 'incoming')), []);
  assert.deepEqual(fs.readdirSync(path.join(f.remoteRoot, 'incoming')), []);
  await assert.rejects(target.send(bundle, () => {}), /核不出连到的是拿着安装锁的那台机器，什么都没写/);
  assert.deepEqual(fs.readdirSync(path.join(f.remoteRoot, 'incoming')), []);
  assert.equal((await f.run('1.0.0', 'install')).result.ok, true);
});

test('Linux 收包那头探锁出错（不是「有人拿着」）：不报就绪、什么都不写', linux, async t => {
  const f = await linuxFixture(t);
  const bundle = f.bundle('1.0.0');
  const signal = new AbortController().signal;
  const session = new SshInstallSession(f.transport, signal);
  const target = new RemoteInstallTarget(session, await remoteInstallProbe(session), signal);
  const lock = await target.lock(() => assert.fail('lock lost'));
  assert.ok(lock);
  const flock = path.join(f.root, 'bin', 'flock');
  fs.writeFileSync(flock, '#!/bin/sh\nfor last do :; done\n[ "$last" = true ] && exit 66\nPATH=/usr/bin:/bin exec flock "$@"\n', { mode: 0o700 });
  try {
    await assert.rejects(target.send(bundle, () => {}), /核不出连到的是拿着安装锁的那台机器，什么都没写/);
  } finally {
    fs.unlinkSync(flock);
    await lock.release();
  }
  assert.deepEqual(fs.readdirSync(path.join(f.remoteRoot, 'incoming')), []);
});

test('Linux 已有旧版：锁忙、空间不足、送包中断、两个指纹错、解包不合格，都保留在跑的旧版', linux, async t => {
  const f = await linuxFixture(t);
  f.bundle('1.0.0');
  assert.equal((await f.run('1.0.0', 'install')).result.ok, true);
  const bundle = f.bundle('2.0.0', { extraTop: true });
  const stillRunning = async () => {
    await f.connection.retry();
    assert.deepEqual(f.connection.device(), { state: 'ready', version: '1.0.0' });
    assert.deepEqual(fs.readdirSync(f.versions), ['1.0.0']);
    assert.deepEqual(f.trace().filter(line => line.startsWith('install ')), ['install 1.0.0']);
  };
  const wrong = { ...bundle.manifest, sha256: '0'.repeat(64) };
  f.assets.set(bundle.names.manifest, JSON.stringify(wrong));
  await assert.rejects(f.run('2.0.0', 'upgrade'), /下载的后台包大小或指纹没有对上/);
  await stillRunning();
  f.assets.set(bundle.names.manifest, JSON.stringify(bundle.manifest));
  const signal = new AbortController().signal;
  const session = new SshInstallSession(f.transport, signal);
  const target = new RemoteInstallTarget(session, await remoteInstallProbe(session), signal);
  const lock = await target.lock(() => assert.fail('lock lost'));
  assert.ok(lock);
  try {
    await assert.rejects(f.run('2.0.0', 'upgrade'), /另一台电脑正在给这台装/);
    await stillRunning();
  } finally { await lock.release(); }
  const df = path.join(f.root, 'bin', 'df');
  fs.writeFileSync(df, '#!/bin/sh\nprintf "head\\nvolume 0 0 1 0 mount\\n"\n', { mode: 0o700 });
  try {
    await assert.rejects(f.run('2.0.0', 'upgrade'), /磁盘空间不够/);
    await stillRunning();
  } finally { fs.unlinkSync(df); }
  const resume = interruptReceive(f);
  try {
    await assert.rejects(f.run('2.0.0', 'upgrade'), /后台包没有送完整|送包中断/);
    await stillRunning();
  } finally { resume(); }
  const partial = assertPartial(f, bundle.names.archive);
  await assert.rejects(f.run('2.0.0', 'upgrade', { cache: { get: async () => ({ ...bundle, manifest: wrong }) } }), /那台机器核出的包指纹不同/);
  assert.equal(fs.existsSync(partial), false);
  await stillRunning();
  await assert.rejects(f.run('2.0.0', 'upgrade'), /包里的文件夹不对/);
  await stillRunning();
});

test('Linux 首装和升级核对已通过，versions 变成软链也报成功且不删旧目录', linux, async t => {
  const f = await linuxFixture(t);
  for (const version of ['1.0.0', '2.0.0']) f.bundle(version);
  for (const [version, action] of [['1.0.0', 'install'], ['2.0.0', 'upgrade']]) {
    const moved = path.join(f.root, 'moved-versions');
    const verify = async (target, connection, goal, signal) => {
      const ok = await verifyRemoteInstall(target, connection, goal, signal, 2300);
      assert.equal(ok, true);
      fs.mkdirSync(path.join(f.versions, '0.9.0'), { recursive: true });
      fs.renameSync(f.versions, moved);
      fs.symlinkSync(moved, f.versions);
      return ok;
    };
    assert.equal((await f.run(version, action, { verify })).result.ok, true);
    assert.ok(fs.existsSync(path.join(moved, '0.9.0')));
    fs.unlinkSync(f.versions);
    fs.renameSync(moved, f.versions);
  }
});

test('Linux 清理保留 1.2、1.2.3.4、v1.2.3 和 1.2.3-rc，只删真正的旧版', linux, async t => {
  const f = await linuxFixture(t);
  f.bundle('2.0.0');
  const wrong = ['1.2', '1.2.3.4', 'v1.2.3', '1.2.3-rc'];
  fs.mkdirSync(f.versions, { recursive: true });
  for (const name of [...wrong, '0.9.0']) fs.mkdirSync(path.join(f.versions, name));
  assert.equal((await f.run('2.0.0', 'install')).result.ok, true);
  assert.deepEqual(fs.readdirSync(f.versions).sort(), [...wrong, '2.0.0'].sort());
});

test('Linux 清理遇上 versions、R、incoming 或候选版本软链时整步跳过，绝不越界', linux, async t => {
  const f = await linuxFixture(t);
  f.bundle('1.0.0');
  assert.equal((await f.run('1.0.0', 'install')).result.ok, true);
  const stale = path.join(f.versions, '0.1.0');
  fs.mkdirSync(stale);
  const realRoot = f.remoteRoot;
  const realVersions = f.versions;
  const rootAlias = path.join(f.root, 'root-alias');
  fs.symlinkSync(realRoot, rootAlias);
  const signal = new AbortController().signal;
  const { ownerStamp } = await remoteInstallProbe(new SshInstallSession(f.transport, signal));
  const command = (root = realRoot) => remoteInstallStorage({ root, realRoot }, 'cleanup', '1.0.0', '', ownerStamp);
  const run = (root) => spawnSync('/bin/sh', ['-c', command(root)], { env: f.env, encoding: 'utf8' });
  assert.equal(run(rootAlias).status, 0);
  assert.ok(fs.existsSync(stale));
  const moved = path.join(f.root, 'moved');
  fs.renameSync(realVersions, moved);
  fs.symlinkSync(moved, realVersions);
  assert.equal(run().status, 0);
  assert.ok(fs.existsSync(stale));
  fs.unlinkSync(realVersions);
  fs.renameSync(moved, realVersions);
  const incoming = path.join(realRoot, 'incoming');
  const movedIncoming = `${incoming}-moved`;
  const archive = serverBundle.forVersion('0.9.0').archive;
  fs.writeFileSync(path.join(incoming, archive), 'keep');
  fs.renameSync(incoming, movedIncoming);
  fs.symlinkSync(movedIncoming, incoming);
  assert.equal(run().status, 0);
  assert.ok(fs.existsSync(stale));
  assert.ok(fs.existsSync(path.join(movedIncoming, archive)));
  fs.unlinkSync(incoming);
  fs.renameSync(movedIncoming, incoming);
  fs.symlinkSync(path.join(f.root, '..'), path.join(realVersions, '0.2.0'));
  assert.equal(run().status, 0);
  assert.ok(fs.existsSync(stale));
  assert.equal(fs.lstatSync(path.join(realVersions, '0.2.0')).isSymbolicLink(), true);
});
