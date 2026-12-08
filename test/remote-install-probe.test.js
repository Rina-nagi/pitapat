const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const remoteInstallProbe = require('../desktop/main/remoteInstallProbe');

const shellTest = process.platform === 'win32' ? '远端探查脚本在 POSIX shell 中验证' : false;

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "probe-a%'b-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const data = path.join(home, 'share');
  const config = path.join(home, 'cfg');
  const commandDir = path.join(home, 'commands');
  for (const directory of [data, config, commandDir]) fs.mkdirSync(directory);
  const root = path.join(data, 'mousecrew/server');
  const unit = path.join(config, 'systemd/user/mousecrew-server.service');
  const effective = path.join(home, 'effective');
  const calls = [];
  const cmd = (name, script) => fs.writeFileSync(path.join(commandDir, name), `#!/bin/sh\n${script}\n`, { mode: 0o700 });
  cmd('uname', `printf 'Linux x86_64\\n'`);
  cmd('getconf', `printf 'glibc 2.31\\n'`);
  cmd('systemctl', `case "$2" in
    is-system-running) echo degraded; exit 1;;
    show)
      if [ -f "$FIXTURE_EFFECTIVE" ]; then cat "$FIXTURE_EFFECTIVE"
      elif [ ! -e "$FIXTURE_UNIT" ]; then
        printf 'LoadState=not-found\\nFragmentPath=\\nDropInPaths=\\nNeedDaemonReload=no\\nExecStart=\\n'
      else exit 1; fi;;
  esac`);
  cmd('loginctl', 'echo Linger=no');
  cmd('id', 'echo tester');
  for (const name of ['tar', 'xz', 'flock']) cmd(name, 'exit 99');
  if (process.platform === 'darwin') {
    cmd('sha256sum', 'exec /usr/bin/shasum -a 256');
    cmd('stat', 'case "$2" in %s) exec /usr/bin/stat -f %z "$4";; *) exec /usr/bin/stat -f "%d:%i:%m:%c:%z" "$4";; esac');
  }
  cmd('df', `printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/mock 200 50 150 25%% /\\n'`);
  cmd('timeout', 'shift 3; exec "$@"');
  cmd('login-shell', `printf 'banner\\n__PITAPAT_LOGIN_PATH__=/login/bin:/usr/bin\\n'`);
  if (process.platform === 'darwin') {
    const script = path.join(commandDir, 'canonical.cjs');
    fs.writeFileSync(script, `const f = require('node:fs'), p = require('node:path');
function resolved(s) { return f.existsSync(s) ? f.realpathSync(s) : p.join(resolved(p.dirname(s)), p.basename(s)); }
console.log(resolved(process.argv[2]));\n`);
    cmd('readlink', 'exec "$FIXTURE_NODE" "$FIXTURE_CANONICAL" "$3"');
  }
  const callerPath = `${commandDir}:/usr/bin:/bin`;
  const session = {
    run(command) {
      calls.push(command);
      const result = spawnSync('/bin/sh', ['-c', command], {
        timeout: 10_000, encoding: 'utf8',
        env: { HOME: home, SHELL: path.join(commandDir, 'login-shell'), PATH: callerPath,
          XDG_DATA_HOME: data, XDG_CONFIG_HOME: config, FIXTURE_NODE: process.execPath,
          FIXTURE_CANONICAL: path.join(commandDir, 'canonical.cjs'), FIXTURE_UNIT: unit, FIXTURE_EFFECTIVE: effective },
      });
      assert.equal(result.error, undefined);
      assert.equal(result.stderr, '');
      return { code: result.status, stdout: result.stdout };
    },
  };
  fs.mkdirSync(path.dirname(unit), { recursive: true });
  return { unit, root, home, session, calls, cmd, callerPath, setEffective: fields => fs.writeFileSync(effective,
    Object.entries(fields).map(([key, value]) => `${key}=${value}\n`).join('')) };
}

function line(versionRoot, executable = `${versionRoot}/node/bin/node`) {
  const escape = (value, arg) => {
    const result = value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%');
    return `"${arg ? result.replace(/\$/g, () => '$$') : result}"`;
  };
  return `[Service]\nExecStart=${escape(executable, false)} ${escape(`${versionRoot}/server/bin/mousecrew-server.js`, true)} run\n`;
}

function loaded(f, base, extra = {}) {
  const node = `${base}/node/bin/node`;
  const script = `${base}/server/bin/mousecrew-server.js`;
  f.setEffective({ LoadState: 'loaded', FragmentPath: f.unit, DropInPaths: '', NeedDaemonReload: 'no',
    ExecStart: `{ path=${node} ; argv[]=${node} ${script} run ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }`, ...extra });
}

test('探查用一条命令，读出用户、磁盘、linger 和登录 PATH，找不到服务才是 none', { skip: shellTest }, async t => {
  const f = fixture(t);
  const info = await remoteInstallProbe(f.session);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(info, {
    kind: 'none', user: 'tester', root: f.root, realRoot: f.root, freeBytes: 150 * 1024, ownerStamp: 'none',
    version: null, loginPath: '/login/bin:/usr/bin', linger: false, lingerCommand: "sudo loginctl enable-linger 'tester'",
  });
  f.cmd('login-shell', 'exit 1');
  assert.equal((await remoteInstallProbe(f.session)).loginPath, f.callerPath);
  fs.writeFileSync(f.unit, '[Service]\nExecStart=\n');
  assert.equal((await remoteInstallProbe(f.session)).kind, 'unknown');
  loaded(f, `${f.root}/versions/1.2.3`);
  assert.equal((await remoteInstallProbe(f.session)).kind, 'unknown');
});

test('ExecStart 在版本目录里才是 app；父级路径、兄弟目录、外部软链均是 self', { skip: shellTest }, async t => {
  const f = fixture(t);
  const actual = `${f.root}/versions/1.2.3`;
  fs.mkdirSync(actual, { recursive: true });
  fs.writeFileSync(f.unit, line(actual));
  loaded(f, actual);
  const owned = await remoteInstallProbe(f.session);
  assert.equal(owned.kind, 'app');
  assert.equal(owned.version, '1.2.3');
  const alias = `${f.home}/alias`;
  fs.symlinkSync(actual, alias, 'dir');
  for (const target of [`${f.root}/../x/versions/1.2.3`, `${f.root}-other/versions/1.2.3`, alias]) {
    fs.writeFileSync(f.unit, line(actual, `${target}/node/bin/node`));
    assert.equal((await remoteInstallProbe(f.session)).kind, 'self');
  }
});

test('ExecStart 写在 R 下但整个版本链接到外面，判成 self', { skip: shellTest }, async t => {
  const f = fixture(t);
  const base = `${f.root}/versions/1.2.3`;
  const external = path.join(f.home, 'outside');
  fs.mkdirSync(path.dirname(base), { recursive: true });
  fs.mkdirSync(external);
  fs.symlinkSync(external, base, 'dir');
  fs.writeFileSync(f.unit, line(base));
  loaded(f, base);
  assert.equal((await remoteInstallProbe(f.session)).kind, 'self');
});

test('磁盘默认单元仍是 App，生效 ExecStart 指到用户后台时不认 App 归属', { skip: shellTest }, async t => {
  const f = fixture(t);
  const app = `${f.root}/versions/1.2.3`;
  fs.writeFileSync(f.unit, line(app));
  loaded(f, app);
  assert.equal((await remoteInstallProbe(f.session)).kind, 'app');
  loaded(f, `${f.home}/自装`);
  assert.equal((await remoteInstallProbe(f.session)).kind, 'self');
});

test('单元有覆盖配置、待重载或生效命令读不到时保守拒绝', { skip: shellTest }, async t => {
  const f = fixture(t);
  const app = `${f.root}/versions/1.2.3`;
  fs.writeFileSync(f.unit, line(app));
  for (const fields of [{ DropInPaths: `${f.home}/override.conf` }, { NeedDaemonReload: 'yes' },
    { FragmentPath: `${f.home}/other.service` }, { ExecStart: '' }, { DropInPaths: 'override\nLoadState=loaded' }]) {
    loaded(f, app, fields);
    assert.ok(['self', 'unknown'].includes((await remoteInstallProbe(f.session)).kind));
  }
});

test('不支持设备有明确原因，读不出归属不会当成空机器', async () => {
  const run = input => remoteInstallProbe({ run: async () => ({ code: 0,
    stdout: ['probe', '1', ...Object.entries(input).flat(), ''].join('\0') }) });
  for (const [change, reason] of [
    [{ system: 'Linux aarch64' }, /x86_64/],
    [{ libc: 'musl' }, /不是 glibc/],
    [{ libc: 'glibc 2.27' }, /2\.28/],
    [{ manager: 'offline' }, /systemd/],
    [{ missing: 'xz flock' }, /xz flock/],
  ]) {
    const info = await run({ system: 'Linux x86_64', libc: 'glibc 2.28', manager: 'running', missing: '', ...change });
    assert.equal(info.kind, 'unsupported');
    assert.match(info.reason, reason);
  }
  assert.equal((await run({ system: 'Linux x86_64' })).kind, 'unknown');
});
