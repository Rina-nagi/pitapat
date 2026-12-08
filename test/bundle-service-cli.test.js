const { ROOT, SERVER_CLI, assert, fs, path, runToExit, temporaryRoot, test } = require('./server-cli-helpers.cjs');
const { PiPackage } = require('../src/lib/PiPackage');

function write(file, contents, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, { mode });
}

function fixture(t) {
  const temp = temporaryRoot(t);
  const root = fs.realpathSync(temp.root);
  const version = path.join(root, 'versions', '旧版本 1.2.3');
  const server = path.join(version, 'server');
  const bin = path.join(server, 'bin', 'mousecrew-server.js');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.copyFileSync(SERVER_CLI, bin);
  fs.symlinkSync(path.join(ROOT, 'src'), path.join(server, 'src'), 'junction');
  const marker = path.join(version, 'BUNDLE.json');
  const node = path.join(version, 'node', 'bin', 'node');
  const piBin = path.join(version, 'pi', 'node_modules', '.bin');
  const pi = path.join(piBin, 'pi');
  const dataDir = path.join(root, 'data');
  const unit = path.join(root, 'config', 'systemd', 'user', 'mousecrew-server.service');
  const calls = path.join(root, 'systemctl.jsonl');
  const preload = path.join(root, 'fake-systemctl.cjs');
  const callerPath = path.join(root, 'caller tools');
  const servicePath = path.join(ROOT, 'src', 'lib', 'system-service.js');
  fs.writeFileSync(preload, `
const fs = require('node:fs');
const service = require(${JSON.stringify(servicePath)});
service.SystemService = class extends service.SystemService {
  constructor(options) {
    super({ ...options, platform: 'linux', user: 'tester', run(command, args) {
      fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify([command, ...args]) + '\\n');
      const stdout = command === 'loginctl' ? 'Linger=yes\\n'
        : args.includes('show') ? 'ActiveState=inactive\\nSubState=dead\\nNRestarts=0\\n' : '';
      return { status: 0, stdout, stderr: '' };
    } });
  }
};
`);
  const env = { NODE_OPTIONS: `--require="${preload.split(path.sep).join('/')}"`, XDG_CONFIG_HOME: path.join(root, 'config'), PATH: callerPath };
  const invoke = (verb, entry = bin, args = ['service', verb, '--data-dir', dataDir]) =>
    runToExit(temp.home, args, env, undefined, { entry });
  return { root, version, bin, marker, node, piBin, pi, dataDir, unit, calls, callerPath, servicePath, invoke };
}

function fakePi(piBin, version) {
  const modules = path.dirname(piBin);
  const pkg = path.join(modules, '@earendil-works', 'pi-coding-agent');
  const entry = path.join(pkg, 'dist', 'index.js');
  const command = path.join(pkg, 'dist', 'pi');
  write(path.join(pkg, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version }));
  write(entry, '');
  write(command, '#!/usr/bin/env node\n', 0o755);
  if (process.platform === 'win32') {
    fs.symlinkSync(path.dirname(command), piBin, 'junction');
  } else {
    fs.mkdirSync(piBin);
    fs.symlinkSync(path.relative(piBin, command), path.join(piBin, 'pi'));
  }
  return { entry, command };
}

test('bundle install pins Node and PATH to the version directory and PiPackage reads that pi', async (t) => {
  const f = fixture(t);
  write(f.marker, '{"version":"1.2.3","pi":"wrong-version"}\n');
  write(f.node, '', 0o755);
  const pi = fakePi(f.piBin, '7.8.9');
  fakePi(f.callerPath, '9.0.0');
  const result = await f.invoke('install');
  assert.equal(result.code, 0, result.stderr || result.stdout);
  const unit = fs.readFileSync(f.unit, 'utf8');
  assert.ok(unit.includes(`ExecStart=${JSON.stringify(f.node)} ${JSON.stringify(f.bin)} run --data-dir ${JSON.stringify(f.dataDir)}\n`), unit);
  const pathLine = unit.split('\n').find(line => line.startsWith('Environment=PATH='));
  const actualPath = JSON.parse(pathLine.slice('Environment=PATH='.length));
  assert.deepEqual(actualPath.split(path.delimiter), [path.dirname(f.node), f.piBin, f.callerPath]);
  assert.deepEqual(new PiPackage({ env: { PATH: actualPath } }).locate(), {
    ...pi, version: '7.8.9', appContext: false,
  });
  assert.match(fs.readFileSync(f.calls, 'utf8'), /"systemctl","--user","start"/);
});

for (const [damage, expected] of [
  ['bad manifest', /BUNDLE\.json 读不出 JSON/],
  ['missing node', /缺少可执行的 Node/],
  ['missing pi', /缺少可执行的 pi/],
]) {
  test(`bundle install refuses ${damage} without writing a unit or touching systemd`, async (t) => {
    const f = fixture(t);
    write(f.marker, damage === 'bad manifest' ? '{' : '{}');
    if (damage !== 'missing node') write(f.node, '', 0o755);
    if (damage !== 'missing pi') write(f.pi, '', 0o755);
    const result = await f.invoke('install');
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stderr, expected);
    assert.equal(fs.existsSync(f.calls), false);
    assert.equal(fs.existsSync(f.unit), false);
  });
}

test('source install, status and uninstall match the original service wiring and unit byte for byte', async (t) => {
  const f = fixture(t);
  const legacy = path.join(f.root, 'source-service-reference.cjs');
  fs.writeFileSync(legacy, `
const { SystemService } = require(${JSON.stringify(f.servicePath)});
async function main() {
  const [verb, dataDir] = process.argv.slice(2);
  const service = new SystemService({ binPath: ${JSON.stringify(f.bin)} });
  const result = await service[verb]({ dataDir });
  for (const line of result.lines) console.log(line);
  if (!result.ok) process.exitCode = result.code || 1;
}
main();
`);
  async function cycle(invoke) {
    const install = await invoke('install');
    assert.equal(install.code, 0, install.stderr || install.stdout);
    const unit = fs.readFileSync(f.unit);
    const status = await invoke('status');
    const uninstall = await invoke('uninstall');
    assert.equal(status.code, 0);
    assert.equal(uninstall.code, 0);
    assert.equal(fs.existsSync(f.unit), false);
    const calls = fs.readFileSync(f.calls);
    fs.unlinkSync(f.calls);
    return { install, unit, status, uninstall, calls };
  }
  const before = await cycle(verb => f.invoke(verb, legacy, [verb, f.dataDir]));
  const after = await cycle(verb => f.invoke(verb));
  assert.deepEqual(after, before);
});
