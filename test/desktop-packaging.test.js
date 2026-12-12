const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const identity = require('../desktop/main/AppIdentity');
const builder = require('../desktop/build/builder.cjs');
const notarizeMac = require('../desktop/scripts/notarize-mac.cjs');

const ROOT = path.resolve(__dirname, '..');
const version = require('../package.json').version;
const NOTCH_HELPER = 'desktop/notch/dist/MousecrewNotch';
const stageSource = fs.readFileSync(path.join(ROOT, 'desktop/scripts/stage-package.cjs'), 'utf8');

function fixture(t, platform = process.platform) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'source');
  const write = (name, content) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  write('package.json', JSON.stringify({ name: 'source', version, scripts: { test: 'must not ship' }, bin: { 'mousecrew-recall': 'bin/mousecrew-recall' } }));
  write('package-lock.json', '{}');
  write('LICENSE', 'license');
  write('NOTICE', 'notice');
  for (const directory of ['src', 'kit', 'skills', 'bin', 'desktop/main', 'desktop/preload', 'desktop/renderer/dist', 'desktop/renderer/dist-mobile']) write(`${directory}/entry`, directory);
  write('desktop/package.json', JSON.stringify({ name: 'source-desktop', dependencies: { 'node-pty': '1.1.0' }, devDependencies: { react: 'test-only' }, scripts: { start: 'not shipped' } }));
  write('desktop/package-lock.json', '{}');
  if (platform === 'darwin') {
    write(NOTCH_HELPER, binaryHeader('darwin', 'arm64'));
    fs.chmodSync(path.join(root, NOTCH_HELPER), 0o755);
  }
  return { base, root };
}

function stageFixture(root, install, target = process) {
  const module = { exports: {} };
  vm.runInNewContext(stageSource, {
    module, __dirname: path.join(root, 'desktop/scripts'), process: target,
    console: { log() {} },
    require(name) {
      if (name === 'node:child_process') return { execFileSync: install };
      if (name === '../main/AppIdentity') return identity;
      if (name === '../../package.json') return { version };
      if (name === './package-directory.cjs') return require('../desktop/scripts/package-directory.cjs');
      if (name.startsWith('./')) return require(path.join(ROOT, 'desktop/scripts', name));
      return require(name);
    },
  });
  return module.exports;
}

function productionInstall(calls, includeTarget, target = process) {
  return (executable, args, options) => {
    calls.push({ executable, args: [...args], cwd: options.cwd });
    assert.equal(executable, process.execPath);
    assert.ok(args.includes('--omit=dev'));
    assert.ok(args.includes('--ignore-scripts'));
    assert.ok(args.includes('--registry=https://registry.npmjs.org'));
    if (path.basename(options.cwd) !== 'desktop') {
      fs.mkdirSync(path.join(options.cwd, 'node_modules/root-runtime'), { recursive: true });
      return;
    }
    const platforms = ['foreign-arch'];
    if (includeTarget) platforms.push(`${target.platform}-${target.arch}`);
    for (const platform of platforms) {
      const directory = path.join(options.cwd, 'node_modules/node-pty/prebuilds', platform);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'spawn-helper'), 'fixture');
      fs.writeFileSync(path.join(directory, 'pty.node'), 'fixture');
    }
    installOtherNative(options.cwd);
  };
}

function installOtherNative(desktop) {
  for (const platform of ['darwin', 'win32', 'linux']) {
    for (const arch of ['arm64', 'x64']) {
      const directory = path.join(desktop, 'node_modules/@earendil-works/pi-tui/native', platform, 'prebuilds', `${platform}-${arch}`);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'platform.node'), binaryHeader(platform, arch));
    }
  }
  for (const arch of ['arm64', 'x64']) {
    const directory = path.join(desktop, 'node_modules/node-pty/third_party/conpty/1.23', `win10-${arch}`);
    fs.mkdirSync(directory, { recursive: true });
    for (const name of ['conpty.dll', 'OpenConsole.exe']) fs.writeFileSync(path.join(directory, name), binaryHeader('win32', arch));
  }
}

function binaryHeader(platform, arch) {
  const bytes = Buffer.alloc(256);
  if (platform === 'linux') {
    bytes.write('7f454c46', 0, 'hex');
    bytes[5] = 1;
    bytes.writeUInt16LE(arch === 'arm64' ? 183 : 62, 18);
  } else if (platform === 'win32') {
    bytes.write('MZ');
    bytes.writeUInt32LE(128, 0x3c);
    bytes.write('PE\u0000\u0000', 128);
    bytes.writeUInt16LE(arch === 'arm64' ? 0xaa64 : 0x8664, 132);
  } else {
    bytes.write('cffaedfe', 0, 'hex');
    bytes.writeUInt32LE(arch === 'arm64' ? 0x100000c : 0x1000007, 4);
  }
  return bytes;
}

function nonNativeHeaders() {
  const javaClass = Buffer.from('cafebabe000000340005010005456d7074790700010100106a6176612f6c616e672f4f626a6563740700030021000200040000000000000000', 'hex');
  const largeClass = Buffer.concat([
    Buffer.from('cafebabe000000340006010005456d7074790700010100106a6176612f6c616e672f4f626a656374070003011000', 'hex'),
    Buffer.alloc(4096, 'a'), javaClass.subarray(43),
  ]);
  return [['initials.txt', Buffer.from('MZ is a pair of initials.\n')],
    ['long-initials.txt', Buffer.from(`MZ ${'ordinary text '.repeat(10)}\n`)],
    ['Empty.class', javaClass], ['Large.class', largeClass]];
}

test('one runtime identity feeds builder and versions derive only from the root manifest', () => {
  assert.deepEqual(Object.keys(identity).sort(), ['appId', 'displayName', 'internalName']);
  assert.notEqual(identity.internalName, identity.displayName);
  assert.equal(builder.productName, identity.displayName);
  assert.equal(builder.appId, identity.appId);
  assert.equal(builder.extraMetadata.version, version);
  assert.equal(builder.asar, true);
  assert.deepEqual(builder.asarUnpack, ['src/**/*', 'kit/**/*', 'bin/**/*', 'node_modules/**/*',
    'desktop/renderer/dist-mobile/**/*', 'desktop/notch/dist/**/*', 'package.json', '**/*.node', '**/node-pty/prebuilds/**']);
  assert.equal(builder.npmRebuild, false);
  assert.equal(builder.publish[0].provider, 'github');
  assert.equal(builder.publish[0].owner, 'Rina-nagi');
  assert.equal(builder.publish[0].repo, 'pitapat');
  assert.equal(builder.win, undefined);
  assert.equal(builder.nsis, undefined);
  assert.equal(require('../desktop/package.json').version, undefined);
  assert.equal(require('../desktop/package-lock.json').version, undefined);
});

test('the backend entry and its working directory follow the asar layout', () => {
  const { backendPaths } = require('../desktop/main/ServerProcess.js');
  const resources = path.join(path.sep, 'Applications', 'mousecrew.app', 'Contents', 'Resources');
  const packed = backendPaths(path.join(resources, 'app.asar'));
  assert.deepEqual(packed, {
    root: path.join(resources, 'app.asar.unpacked'),
    server: path.join(resources, 'app.asar.unpacked', 'src', 'server.js'),
  });
  const unpacked = backendPaths(path.join(path.sep, 'worktrees', 'mousecrew'));
  assert.deepEqual(unpacked, {
    root: path.join(path.sep, 'worktrees', 'mousecrew'),
    server: path.join(path.sep, 'worktrees', 'mousecrew', 'src', 'server.js'),
  });
});

test('the real builder filter retains the complete nested production tree instead of its default exclusion', t => {
  const { base, root } = fixture(t);
  const { getMainFileMatchers } = require('../desktop/node_modules/app-builder-lib/out/fileMatcher');
  const names = ['node-pty/package.json', '@earendil-works/pi-coding-agent/package.json', 'marked/package.json', `node-pty/prebuilds/${process.platform}-${process.arch}/pty.node`];
  for (const name of names) {
    const file = path.join(root, 'desktop/node_modules', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'fixture');
  }
  function filter(files) {
    const packager = { info: { projectDir: root, buildResourcesDir: 'build-resources', config: { files: [...files] }, debugLogger: { isEnabled: false } } };
    return getMainFileMatchers(root, path.join(base, 'app'), value => value, {}, packager, path.join(base, 'out'), false)[0].createFilter();
  }
  const old = filter(['**/*']);
  const current = filter(builder.files);
  const modules = path.join(root, 'desktop/node_modules');
  assert.equal(old(path.join(modules, names[0]), fs.statSync(path.join(modules, names[0]))), false);
  assert.equal(current(modules, fs.statSync(modules)), true);
  for (const name of names) {
    const file = path.join(modules, name);
    assert.equal(current(file, fs.statSync(file)), true, name);
  }
});

test('one content check protects the pre-sign hook and final package including all transitive production packages', t => {
  const { base, root: stage } = fixture(t);
  const packageContents = require('../desktop/scripts/package-contents.cjs');
  function write(relative, content) {
    const file = path.join(stage, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  write('desktop/package.json', JSON.stringify({ dependencies: { '@earendil-works/pi-coding-agent': '1.4.0', '@narumitw/pi-usage': '0.68.1', 'node-pty': '1.1.0' } }));
  for (const [name, revision] of [['@earendil-works/pi-coding-agent', '1.4.0'], ['@narumitw/pi-usage', '0.68.1'], ['node-pty', '1.1.0'], ['marked', '18.0.14'], ['@earendil-works/pi-coding-agent/node_modules/nested', '1.0.0']]) {
    write(`desktop/node_modules/${name}/package.json`, JSON.stringify({ name: name.split('/node_modules/').at(-1), version: revision }));
  }
  for (const name of ['src/server.js', 'bin/mousecrew-recall', 'node_modules/root/package.json', 'desktop/main/AppIdentity.js', 'desktop/renderer/dist/index.html', 'desktop/renderer/dist-mobile/index.html',
    'desktop/renderer/dist/THIRD-PARTY-NOTICES.txt', 'desktop/renderer/dist-mobile/THIRD-PARTY-NOTICES.txt']) write(name, 'fixture');
  const target = `${process.platform}-${process.arch}`;
  write(`desktop/node_modules/node-pty/prebuilds/${target}/spawn-helper`, 'fixture');
  fs.chmodSync(path.join(stage, `desktop/node_modules/node-pty/prebuilds/${target}/spawn-helper`), 0o755);
  if (process.platform === 'win32') {
    for (const entry of ['conpty/conpty.dll', 'conpty/OpenConsole.exe']) write(`desktop/node_modules/node-pty/prebuilds/${target}/${entry}`, 'fixture');
  }
  const resources = path.join(base, 'resources');
  const runtime = path.join(resources, 'app');
  fs.mkdirSync(resources, { recursive: true });
  fs.writeFileSync(path.join(resources, 'app-update.yml'), 'provider: github\nowner: Rina-nagi\nrepo: pitapat\nupdaterCacheDirName: mousecrew-updater\n');
  fs.cpSync(stage, runtime, { recursive: true });
  const context = { appOutDir: base, electronPlatformName: process.platform, arch: require('../desktop/node_modules/electron-builder').Arch[process.arch],
    packager: { info: { appDir: stage }, getResourcesDir: () => resources } };
  builder.afterPack(context);
  const input = { resources, runtime, stage, platform: process.platform, arch: process.arch };
  const packages = packageContents(input);
  assert.equal(packages.length, 5);
  assert.ok(packages.includes('marked=marked@18.0.14'));
  const cases = [
    ['missing-pi', root => fs.rmSync(path.join(root, 'desktop/node_modules/@earendil-works/pi-coding-agent'), { recursive: true }), /Missing runtime path/],
    ['missing-pty', root => fs.rmSync(path.join(root, 'desktop/node_modules/node-pty'), { recursive: true }), /Missing runtime path/],
    ['missing-transitive', root => fs.rmSync(path.join(root, 'desktop/node_modules/marked'), { recursive: true }), /inventory differs/],
    ['extra-package', root => { const directory = path.join(root, 'desktop/node_modules/extra'); fs.mkdirSync(directory); fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'extra', version: '1.0.0' })); }, /inventory differs/],
    ['changed-version', root => fs.writeFileSync(path.join(root, 'desktop/node_modules/marked/package.json'), JSON.stringify({ name: 'marked', version: '0.0.0' })), /inventory differs/],
    ['foreign-prebuild', root => fs.mkdirSync(path.join(root, 'desktop/node_modules/node-pty/prebuilds/foreign')), /only the target/],
    ['missing-target', root => fs.rmSync(path.join(root, `desktop/node_modules/node-pty/prebuilds/${target}`), { recursive: true }), /only the target/],
    ['missing-notices', root => fs.rmSync(path.join(root, 'desktop/renderer/dist-mobile/THIRD-PARTY-NOTICES.txt')), /Missing third-party notices: desktop\/renderer\/dist-mobile\//],
    ['empty-notices', root => fs.writeFileSync(path.join(root, 'desktop/renderer/dist/THIRD-PARTY-NOTICES.txt'), '\n'), /Missing third-party notices: desktop\/renderer\/dist\//],
  ];
  if (process.platform === 'darwin') cases.push(['helper-not-executable', root => fs.chmodSync(path.join(root, `desktop/node_modules/node-pty/prebuilds/${target}/spawn-helper`), 0o644), /must be executable/],
    ['missing-notch-helper', root => fs.rmSync(path.join(root, NOTCH_HELPER)), /Missing unpacked notch helper/],
    ['notch-helper-not-executable', root => fs.chmodSync(path.join(root, NOTCH_HELPER), 0o644), /notch helper must be executable/],
    ['notch-helper-x64', root => fs.writeFileSync(path.join(root, NOTCH_HELPER), binaryHeader('darwin', 'x64')), /arm64 Mach-O/]);
  for (const [name, alter, message] of cases) {
    const copy = path.join(base, name);
    fs.cpSync(stage, copy, { recursive: true });
    alter(copy);
    assert.throws(() => packageContents({ ...input, runtime: copy }), message, name);
  }
  for (const [name, content, message] of [
    ['feed-wrong-repo', 'provider: github\nowner: Rina-nagi\nrepo: sample-private\n', /repo is sample-private/],
    ['feed-token', 'provider: github\nowner: Rina-nagi\nrepo: pitapat\ntoken: abc\n', /must not carry a token/],
    ['feed-missing', null, /Missing update feed config/],
  ]) {
    const copy = path.join(base, name), feed = path.join(base, `${name}-resources`);
    fs.cpSync(stage, copy, { recursive: true });
    fs.cpSync(resources, feed, { recursive: true });
    if (content === null) fs.rmSync(path.join(feed, 'app-update.yml'));
    else fs.writeFileSync(path.join(feed, 'app-update.yml'), content);
    assert.throws(() => packageContents({ ...input, resources: feed, runtime: copy }), message, name);
  }
});

test('staging rejects existing, in-repository, aliased, cross-platform and invalid npm targets before installation', { skip: !['darwin', 'win32'].includes(process.platform) }, t => {
  const { base, root } = fixture(t);
  const calls = [];
  const stage = stageFixture(root, (...args) => calls.push(args));
  const destination = path.join(base, 'stage');
  const input = { destination, platform: process.platform, arch: process.arch, npmCli: process.execPath };
  assert.throws(() => stage({ ...input, destination: 'relative' }), /absolute/);
  assert.throws(() => stage({ ...input, destination: path.join(root, 'inside') }), /outside/);
  const alias = path.join(base, 'alias');
  fs.symlinkSync(root, alias, 'junction');
  assert.throws(() => stage({ ...input, destination: path.join(alias, 'inside') }), /outside/);
  fs.mkdirSync(destination);
  fs.writeFileSync(path.join(destination, 'keep'), 'unchanged');
  assert.throws(() => stage(input), /must not exist/);
  assert.equal(fs.readFileSync(path.join(destination, 'keep'), 'utf8'), 'unchanged');
  assert.throws(() => stage({ ...input, destination: path.join(base, 'foreign'), platform: 'linux' }), /target Mac or Windows/);
  assert.throws(() => stage({ ...input, destination: path.join(base, 'no-npm'), npmCli: 'npm' }), /through npm/);
  assert.equal(calls.length, 0);
});

test('one staging program includes bin, root production dependencies and both dist trees, without source dev dependencies', { skip: !['darwin', 'win32'].includes(process.platform) }, t => {
  const { base, root } = fixture(t);
  const calls = [];
  const stage = stageFixture(root, productionInstall(calls, true));
  const destination = path.join(base, 'stage');
  assert.equal(stage({ destination, platform: process.platform, arch: process.arch, npmCli: process.execPath }), destination);
  assert.equal(calls.length, 2);
  const manifest = JSON.parse(fs.readFileSync(path.join(destination, 'package.json'), 'utf8'));
  assert.equal(manifest.name, identity.internalName);
  assert.equal(manifest.productName, identity.displayName);
  assert.equal(manifest.version, version);
  assert.equal(manifest.main, 'desktop/main/index.js');
  assert.deepEqual(manifest.bin, { 'mousecrew-recall': 'bin/mousecrew-recall' });
  assert.equal(manifest.scripts, undefined);
  const desktop = JSON.parse(fs.readFileSync(path.join(destination, 'desktop/package.json'), 'utf8'));
  assert.equal(desktop.devDependencies, undefined);
  assert.equal(desktop.scripts, undefined);
  for (const entry of ['LICENSE', 'NOTICE', 'bin/entry', 'kit/entry', 'node_modules/root-runtime', 'desktop/main/entry', 'desktop/renderer/dist/entry', 'desktop/renderer/dist-mobile/entry']) assert.ok(fs.existsSync(path.join(destination, entry)), entry);
  assert.ok(fs.existsSync(path.join(root, 'skills/entry')));
  assert.equal(fs.existsSync(path.join(destination, 'skills')), false);
  const prebuilds = path.join(destination, 'desktop/node_modules/node-pty/prebuilds');
  assert.deepEqual(fs.readdirSync(prebuilds), [`${process.platform}-${process.arch}`]);
  if (process.platform === 'darwin') assert.ok(fs.statSync(path.join(prebuilds, `${process.platform}-${process.arch}`, 'spawn-helper')).mode & 0o111);
  if (process.platform === 'darwin') assert.ok(fs.statSync(path.join(destination, NOTCH_HELPER)).mode & 0o111);
  else assert.equal(fs.existsSync(path.join(destination, 'desktop/notch')), false);
});

test('a Mac package refuses to stage without the notch helper', { skip: process.platform !== 'darwin' }, t => {
  const { base, root } = fixture(t);
  fs.rmSync(path.join(root, NOTCH_HELPER));
  const calls = [];
  const stage = stageFixture(root, productionInstall(calls, true));
  assert.throws(() => stage({ destination: path.join(base, 'stage'), platform: 'darwin', arch: process.arch, npmCli: process.execPath }), /Missing desktop\/notch\/dist\/MousecrewNotch/);
  assert.equal(calls.length, 0);
});

test('missing target native prebuild fails before removing the other platform', { skip: !['darwin', 'win32'].includes(process.platform) }, t => {
  const { base, root } = fixture(t);
  const stage = stageFixture(root, productionInstall([], false));
  const destination = path.join(base, 'missing');
  assert.throws(() => stage({ destination, platform: process.platform, arch: process.arch, npmCli: process.execPath }), /ENOENT|prebuild is missing/);
  assert.ok(fs.existsSync(path.join(destination, 'desktop/node_modules/node-pty/prebuilds/foreign-arch')));
});

test('both staging entry paths prune foreign native directories and reject unexpected foreign binary headers', t => {
  for (const [platform, arch] of [['darwin', 'arm64'], ['win32', 'x64']]) {
    const { base, root } = fixture(t, platform);
    const target = { platform, arch, execPath: process.execPath };
    const install = (executable, args, options) => {
      productionInstall([], true, target)(executable, args, options);
      for (const [name, bytes] of nonNativeHeaders()) fs.writeFileSync(path.join(options.cwd, 'node_modules', name), bytes);
    };
    const stage = stageFixture(root, install, target);
    const destination = path.join(base, 'stage');
    stage({ destination, platform, arch, npmCli: process.execPath });
    const modules = path.join(destination, 'desktop/node_modules');
    assert.deepEqual(fs.readdirSync(path.join(modules, '@earendil-works/pi-tui/native')), [platform]);
    assert.deepEqual(fs.readdirSync(path.join(modules, `@earendil-works/pi-tui/native/${platform}/prebuilds`)), [`${platform}-${arch}`]);
    const conpty = path.join(modules, 'node-pty/third_party/conpty');
    if (platform === 'darwin') assert.equal(fs.existsSync(conpty), false);
    else assert.deepEqual(fs.readdirSync(path.join(conpty, '1.23')), ['win10-x64']);
    const failed = path.join(base, 'foreign');
    const installForeign = (executable, args, options) => {
      install(executable, args, options);
      fs.writeFileSync(path.join(options.cwd, 'node_modules/unexpected.native'), binaryHeader('linux', 'x64'));
    };
    assert.throws(() => stageFixture(root, installForeign, target)({ destination: failed, platform, arch, npmCli: process.execPath }),
      error => /Foreign native binaries/.test(error.message) && error.message.includes(`node_modules${path.sep}unexpected.native: linux-x64`)
        && error.message.includes(`desktop${path.sep}node_modules${path.sep}unexpected.native: linux-x64`));
  }
});

test('native scanning reads ELF, PE, thin and universal Mach-O headers, not extensions', t => {
  const { base } = fixture(t);
  const scan = require('../desktop/scripts/scan-native-binaries.cjs');
  const destination = path.join(base, 'scan');
  fs.mkdirSync(path.join(destination, 'node_modules'), { recursive: true });
  fs.mkdirSync(path.join(destination, 'desktop/node_modules'), { recursive: true });
  const file = path.join(destination, 'node_modules/opaque.data');
  for (const [platform, arch] of [['linux', 'x64'], ['linux', 'arm64'], ['win32', 'x64'], ['win32', 'arm64'], ['darwin', 'arm64'], ['darwin', 'x64']]) {
    fs.writeFileSync(file, binaryHeader(platform, arch));
    assert.equal(scan(destination, platform, arch), 1);
    assert.throws(() => scan(destination, platform, arch === 'arm64' ? 'x64' : 'arm64'), /opaque.data:/);
    assert.throws(() => scan(destination, platform === 'darwin' ? 'win32' : 'darwin', arch), /opaque.data:/);
  }
  const overlappingPE = binaryHeader('win32', 'x64');
  overlappingPE.copy(overlappingPE, 4, 128, 134);
  overlappingPE.writeUInt32LE(4, 0x3c);
  fs.writeFileSync(file, overlappingPE);
  assert.equal(scan(destination, 'win32', 'x64'), 1);
  assert.throws(() => scan(destination, 'darwin', 'arm64'), /win32-x64/);
  for (const [magic, integer, stride] of [['cafebabe', 'writeUInt32BE', 20], ['bebafeca', 'writeUInt32LE', 20], ['cafebabf', 'writeUInt32BE', 32], ['bfbafeca', 'writeUInt32LE', 32]]) {
    const tableEnd = 8 + 2 * stride;
    const bytes = Buffer.alloc(tableEnd + 512);
    bytes.write(magic, 0, 'hex');
    bytes[integer](2, 4);
    const offsetInteger = stride === 32 ? integer.replace('UInt32', 'BigUInt64') : integer;
    for (const [index, arch] of ['x64', 'arm64'].entries()) {
      const record = 8 + index * stride;
      bytes[integer](arch === 'arm64' ? 0x100000c : 0x1000007, record);
      bytes[offsetInteger](stride === 32 ? BigInt(tableEnd + index * 256) : tableEnd + index * 256, record + 8);
      bytes[offsetInteger](stride === 32 ? 256n : 256, record + (stride === 32 ? 16 : 12));
      binaryHeader('darwin', arch).copy(bytes, tableEnd + index * 256);
    }
    fs.writeFileSync(file, bytes);
    assert.equal(scan(destination, 'darwin', 'arm64'), 1);
    assert.equal(scan(destination, 'darwin', 'x64'), 1);
    assert.throws(() => scan(destination, 'win32', 'x64'), /darwin-x64\+arm64/);
    bytes[integer](0x1000007, 8 + stride);
    binaryHeader('darwin', 'x64').copy(bytes, tableEnd + 256);
    fs.writeFileSync(file, bytes);
    assert.throws(() => scan(destination, 'darwin', 'arm64'), /darwin-x64\+x64/);
    bytes.write('!<arch>\n', tableEnd);
    bytes[offsetInteger](stride === 32 ? 8n : 8, 8 + (stride === 32 ? 16 : 12));
    fs.writeFileSync(file, bytes);
    assert.equal(scan(destination, 'darwin', 'x64'), 1);
    assert.throws(() => scan(destination, 'win32', 'x64'), /darwin-x64\+x64/);
  }
  fs.writeFileSync(path.join(destination, 'desktop/node_modules/debug.pdb'), 'Microsoft C/C++ MSF 7.00\r\n');
  for (const [name, bytes] of [['ordinary', Buffer.from('ordinary text')], ...nonNativeHeaders()]) {
    fs.writeFileSync(file, bytes);
    for (const [platform, arch] of [['darwin', 'arm64'], ['win32', 'x64']]) {
      assert.equal(scan(destination, platform, arch), 0, `${name} on ${platform}-${arch}`);
    }
  }
});

test('notary submission and wait failures keep a received submission id and never upload again', async t => {
  const evidence = fs.mkdtempSync(path.join(os.tmpdir(), 'notary-'));
  t.after(() => fs.rmSync(evidence, { recursive: true, force: true }));
  const calls = [];
  let waits = 0;
  const tools = {
    async retry(phase, executable, args) {
      calls.push({ phase, executable, args });
      return { stdout: '', stderr: '' };
    },
    run(phase, executable, args) {
      calls.push({ phase, executable, args });
      if (args[1] === 'submit') throw Object.assign(new Error('connection lost after receipt'), { stdout: JSON.stringify({ id: 'fixture-id' }), stderr: '' });
      if (++waits === 1) throw Object.assign(new Error('Timeout of 900s'), { stdout: '', stderr: JSON.stringify({ id: 'fixture-id', status: 'In Progress' }) });
      return { stdout: JSON.stringify({ id: 'fixture-id', status: 'Accepted' }), stderr: '' };
    },
    isTransient() { return false; },
  };
  const result = await notarizeMac({ file: 'fixture.zip', tools, evidence, phase: 'app' });
  assert.equal(result.id, 'fixture-id');
  assert.equal(calls.filter(call => call.args[1] === 'submit').length, 1);
  assert.ok(calls.find(call => call.args[1] === 'submit').args.includes('--no-s3-acceleration'));
  const waitCalls = calls.filter(call => call.args[1] === 'wait');
  assert.equal(waitCalls.length, 2);
  assert.ok(waitCalls.every(call => call.args[2] === 'fixture-id'));
  assert.ok(calls.every(call => call.args.includes('mousecrew-notary')));
});

function macBuildFixture(t, { signatureValid = true, ticketValid = true } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-hooks-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const calls = [];
  const builds = [];
  let artifactHook;
  const tools = {
    run(phase, executable, args) {
      calls.push(phase);
      if (phase === 'reuse-app-codesign' && !signatureValid) throw new Error('bad signature');
      if (phase === 'reuse-app-staple-validate' && !ticketValid) throw new Error('no ticket');
      if (phase === 'reuse-app-copy') fs.cpSync(args[0], args[1], { recursive: true });
      return { stdout: '', stderr: `Authority=Developer ID Application: ${require('../desktop/build/mac.cjs').identity}` };
    },
    retry: async phase => { calls.push(phase); return { stdout: '', stderr: '' }; },
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'desktop/scripts/build-mac.cjs'), 'utf8'), {
    module, __dirname: path.join(ROOT, 'desktop/scripts'), process: { platform: 'darwin', arch: 'arm64' }, console: { log() {} },
    require(name) {
      if (name.startsWith('node:')) return require(name);
      if (name === 'electron-builder') return {
        Arch: { arm64: 'arm64' }, Platform: { MAC: { createTarget: () => 'mac-arm64' } },
        async build(options) {
          assert.equal(options.publish, 'never');
          assert.equal(options.config.forceCodeSigning, true);
          assert.equal(options.config.dmg.writeUpdateInfo, false);
          artifactHook = options.config.artifactBuildCompleted;
          builds.push(options);
          if (!options.prepackaged) {
            await options.config.afterPack();
            const appOutDir = path.join(options.config.directories.output, 'mac-arm64');
            fs.mkdirSync(path.join(appOutDir, `${identity.displayName}.app`), { recursive: true });
            calls.push('sign-app');
            await options.config.afterSign({ appOutDir, packager: { appInfo: { productFilename: identity.displayName } } });
          }
          calls.push('build-archives');
          const event = { file: path.join(base, 'result.dmg'), target: {}, packager: {}, safeArtifactName: 'result.dmg', isWriteUpdateInfo: false };
          await artifactHook(event);
          assert.equal(event.isWriteUpdateInfo, true);
          assert.deepEqual(event.updateInfo, { sha512: 'stapled-bytes', size: 123 });
          calls.push('publish-update-info');
          return [event.file];
        },
      };
      if (name === 'app-builder-lib/out/targets/differentialUpdateInfoBuilder') return {
        async createBlockmap(file) {
          calls.push('create-final-blockmap');
          await artifactHook({ file: `${file}.blockmap` });
          return { sha512: 'stapled-bytes', size: 123 };
        },
      };
      if (name === '../build/builder.cjs') return { ...builder, afterPack: () => { calls.push('contents-before-sign'); } };
      if (name === './mac-tools.cjs') return () => tools;
      if (name === './notarize-mac.cjs') return async ({ phase, evidence }) => {
        if (phase === 'app') assert.ok(fs.existsSync(path.join(evidence, 'signed-app.json')));
        calls.push(`notary-${phase}`);
        return { id: phase };
      };
      return require(path.resolve(ROOT, 'desktop/scripts', name));
    },
  });
  async function run(name, candidate = 'fixture') {
    const directory = path.join(base, name);
    fs.mkdirSync(directory);
    return module.exports({ stage: path.join(directory, 'stage'), output: path.join(directory, 'artifacts-1'),
      evidence: path.join(directory, 'mac-build-1'), cache: base, candidate });
  }
  return { base, calls, builds, run };
}

test('Mac builder records signed App before notary, staples before archives and computes metadata after DMG stapling', async t => {
  const { base, calls, run } = macBuildFixture(t);
  await run('mac-1');
  const record = JSON.parse(fs.readFileSync(path.join(base, 'mac-1/mac-build-1/signed-app.json'), 'utf8'));
  assert.equal(record.candidate, 'fixture');
  assert.equal(record.version, version);
  assert.ok(fs.existsSync(record.app));
  assert.deepEqual(calls, ['contents-before-sign', 'sign-app', 'app-notary-zip', 'notary-app', 'app-staple', 'app-staple-validate', 'build-archives', 'dmg-sign', 'notary-dmg', 'dmg-staple', 'dmg-staple-validate', 'create-final-blockmap', 'publish-update-info']);
});

test('Mac retries copy a live-verified signed App, skip signing, and the third attempt can reuse the second', async t => {
  const { base, calls, builds, run } = macBuildFixture(t);
  await run('mac-1');
  for (const attempt of ['mac-2', 'mac-3']) {
    calls.length = 0;
    await run(attempt);
    assert.deepEqual(calls, ['reuse-app-codesign', 'reuse-app-authority', 'reuse-app-copy', 'reuse-app-staple-validate',
      'build-archives', 'dmg-sign', 'notary-dmg', 'dmg-staple', 'dmg-staple-validate', 'create-final-blockmap', 'publish-update-info']);
    const app = JSON.parse(fs.readFileSync(path.join(base, attempt, 'mac-build-1/signed-app.json'), 'utf8')).app;
    assert.equal(builds.at(-1).prepackaged, app);
    assert.ok(fs.existsSync(app));
  }
});

test('Mac retry notarizes the copied signed App before building archives if its live ticket check fails', async t => {
  const { calls, run } = macBuildFixture(t, { ticketValid: false });
  await run('mac-1');
  calls.length = 0;
  await run('mac-2');
  assert.deepEqual(calls, ['reuse-app-codesign', 'reuse-app-authority', 'reuse-app-copy', 'reuse-app-staple-validate',
    'app-notary-zip', 'notary-app', 'app-staple', 'app-staple-validate', 'build-archives', 'dmg-sign', 'notary-dmg',
    'dmg-staple', 'dmg-staple-validate', 'create-final-blockmap', 'publish-update-info']);
});

test('Mac retry rebuilds for a changed commit, changed version, missing record or failed live signature', async t => {
  for (const reason of ['commit', 'version', 'missing', 'signature']) {
    const { base, calls, builds, run } = macBuildFixture(t, { signatureValid: reason !== 'signature' });
    await run('mac-1');
    const receipt = path.join(base, 'mac-1/mac-build-1/signed-app.json');
    const record = JSON.parse(fs.readFileSync(receipt, 'utf8'));
    if (reason === 'missing') fs.rmSync(receipt);
    if (reason === 'version') fs.writeFileSync(receipt, JSON.stringify({ ...record, version: '0.0.0' }));
    calls.length = 0;
    await run('mac-2', reason === 'commit' ? 'different' : 'fixture');
    assert.equal(builds.at(-1).prepackaged, undefined, reason);
    assert.ok(calls.includes('sign-app'), reason);
    assert.ok(calls.includes('notary-app'), reason);
    assert.equal(calls.includes('reuse-app-copy'), false, reason);
  }
});

test('local fake model requests real recall through Pi tools, then replies to the tool result', async t => {
  const evidence = fs.mkdtempSync(path.join(os.tmpdir(), 'model-proof-'));
  t.after(() => fs.rmSync(evidence, { recursive: true, force: true }));
  const { packageFakeModel, packageNonce, packageReply, recallCommand, recallExit } = require('../desktop/scripts/package-fake-model.cjs');
  const model = await packageFakeModel(evidence);
  const post = body => fetch(`${model.baseUrl}/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  try {
    for (const body of [null, {}, { messages: [null] }]) assert.equal((await post(body)).status, 400);
    const nonce = packageNonce('PACKAGE');
    const user = { role: 'user', content: nonce };
    const body = { model: 'package-probe', messages: [user], stream: true, tools: [{ type: 'function', function: { name: 'bash' } }] };
    const response = await post(body);
    assert.equal(response.status, 200);
    const chunks = (await response.text()).split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
    const call = chunks[0].choices[0].delta.tool_calls[0];
    assert.equal(call.function.name, 'bash');
    assert.equal(JSON.parse(call.function.arguments).command, recallCommand(nonce));
    assert.ok(chunks.some(chunk => chunk.choices[0]?.finish_reason === 'tool_calls'));
    const fixtureOutput = `/fixture/bin/mousecrew-recall\n${nonce}\n${recallExit}=0`;
    const done = await post({ ...body, stream: false, messages: [user, { role: 'tool', tool_call_id: call.id, content: fixtureOutput }] });
    assert.equal(done.status, 200);
    assert.ok((await done.json()).choices[0].message.content.includes(packageReply(nonce)));
    assert.equal(model.requests.at(-1).toolResult, fixtureOutput);
  } finally {
    await model.close();
  }
});

test('C014 compares complete source and packaged Console error multisets without hiding new errors', t => {
  const { base } = fixture(t);
  const { consoleReport, compareConsole } = require('../desktop/scripts/package-renderer-checks.cjs');
  let sequence = 0;
  function record(messages) {
    const evidence = path.join(base, `console-${++sequence}`);
    fs.mkdirSync(evidence);
    const errors = consoleReport({ evidence, token: 'fixture-token', renderer: { messages } });
    return { errors, retained: fs.readFileSync(path.join(evidence, 'console.json'), 'utf8') };
  }
  const entry = (text, source = 'security') => ({ method: 'Log.entryAdded', params: { entry: { source, level: 'error', text } } });
  const original = "Applying inline style 'nonce-fixtureA' size 12 hash sha256-keepThis";
  const changed = "Applying inline style 'nonce-fixtureB' size 34 hash sha256-keepThis";
  const api = { method: 'Runtime.consoleAPICalled', params: { type: 'error', args: [{ value: 'original console error' }] } };
  const exception = file => ({ method: 'Runtime.exceptionThrown', params: { exceptionDetails: { text: 'Uncaught', exception: { className: 'TypeError', description: `TypeError: original exception\n    at ${file}` } } } });
  const source = record([entry(original), api, exception('source.js'), { method: 'Runtime.consoleAPICalled', params: { type: 'log', args: [{ value: 'fixture-token' }] } }]);
  const packaged = record([exception('packaged.js'), entry(changed), api]);
  assert.deepEqual(compareConsole(source.errors, packaged.errors), { sourceErrors: 3, packagedErrors: 3, matches: true });
  assert.ok(source.retained.includes('nonce-fixtureA'));
  assert.ok(source.retained.includes('size 12'));
  assert.ok(source.retained.includes('at source.js'));
  assert.ok(source.retained.includes('[local-token-omitted]'));
  assert.ok(!source.retained.includes('fixture-token'));
  assert.deepEqual(compareConsole([], []), { sourceErrors: 0, packagedErrors: 0, matches: true });
  for (const messages of [
    [entry(changed), api, exception('packaged.js'), entry(changed)],
    [entry(changed, 'network'), api, exception('packaged.js')],
    [entry(changed.replace('inline style', 'inline script')), api, exception('packaged.js')],
    [entry(changed.replace('sha256-keepThis', 'sha256-different')), api, exception('packaged.js')],
    [entry(changed), api],
    [entry(changed), { ...api, params: { ...api.params, args: [{ value: 'new console error' }] } }, exception('packaged.js')],
    [entry(changed), api, { method: 'Runtime.exceptionThrown', params: { exceptionDetails: { text: 'Uncaught', exception: { className: 'TypeError', description: 'TypeError: changed exception' } } } }],
  ]) assert.throws(() => compareConsole(source.errors, record(messages).errors), /differs from source/);
});

test('Mac home guard applies C-006 only to live userData and still catches other metadata leaks', { skip: process.platform !== 'darwin' }, t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'home-guard-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  const unrelated = path.join(home, 'Library/Caches/ordinary');
  const related = path.join(home, 'Library/Caches/npm');
  const appleCache = path.join(home, 'Library/Preferences/com.apple.CloudSubscriptionFeatures.cache.plist');
  const dotCache = path.join(home, '.cache');
  const workshop = path.join(home, 'mousecrew/entry');
  const daily = path.join(home, 'Library/Application Support', identity.internalName);
  const appPreference = path.join(home, 'Library/Preferences', `${identity.appId}.plist`);
  const before = { home, entries: { [daily]: { mtime_ns: 1 }, [unrelated]: { mtime_ns: 1 }, [related]: { mtime_ns: 1 }, [workshop]: { mtime_ns: 1 }, [appPreference]: { mtime_ns: 1 }, [appleCache]: { mtime_ns: 1 }, [dotCache]: { mtime_ns: 1 } },
    electron_keys: [], app_domain: identity.appId, application_keys: ['user.preference'] };
  const beforeFile = path.join(base, 'before.json');
  fs.writeFileSync(beforeFile, JSON.stringify(before));
  const cases = [
    [{ ...before, electron_keys: ['AppleTextDirection'] }, true],
    [{ ...before, entries: { ...before.entries, [unrelated]: { mtime_ns: 2 } } }, true],
    [{ ...before, electron_keys: ['unexpected'] }, false],
    [{ ...before, entries: { ...before.entries, [appPreference]: { mtime_ns: 2 } }, application_keys: ['user.preference', 'AppleTextDirection'] }, true],
    [{ ...before, application_keys: ['user.preference', 'unexpected'] }, false],
    [{ ...before, application_keys: [] }, false],
    [{ ...before, entries: { ...before.entries, [related]: { mtime_ns: 2 } } }, false],
    [{ ...before, entries: { ...before.entries, [workshop]: { mtime_ns: 2 } } }, false],
    [{ ...before, entries: { ...before.entries, added: { mtime_ns: 1 } } }, false],
    [{ ...before, entries: { ...before.entries, [daily]: { mtime_ns: 2 } } }, true],
    [{ ...before, entries: { ...before.entries, [path.join(daily, 'home-inbox/new')]: { mtime_ns: 1 } } }, true],
    [{ ...before, entries: Object.fromEntries(Object.entries(before.entries).filter(([key]) => key !== daily)) }, true],
    [{ ...before, entries: { ...before.entries, [`${daily}-another`]: { mtime_ns: 1 } } }, false],
    [{ ...before, entries: { ...before.entries, [appleCache]: { mtime_ns: 2 } } }, true],
    [{ ...before, entries: { ...before.entries, [dotCache]: { mtime_ns: 2 } } }, false],
  ];
  for (const [index, [after, accepted]] of cases.entries()) {
    const afterFile = path.join(base, `after-${index}.json`);
    fs.writeFileSync(afterFile, JSON.stringify(after));
    const result = spawnSync('python3', ['-B', path.join(ROOT, 'desktop/scripts/mac-home-guard.py'), 'compare', beforeFile, afterFile,
      path.join(base, `diff-${index}.json`), identity.internalName, identity.displayName, identity.appId], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status === 0, accepted, `${index}: ${result.stdout}\n${result.stderr}`);
  }
});

test('Mac home guard judges markers and .cache only below the home directory, not in the home path itself', { skip: process.platform !== 'darwin' }, t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'home-guard-prefix-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'with-npm-electron', '.cache', 'home');
  const ordinary = path.join(home, 'Library/Caches/ordinary');
  const npmCache = path.join(home, 'Library/Caches/npm');
  const before = { home, entries: { [ordinary]: { mtime_ns: 1 }, [npmCache]: { mtime_ns: 1 } },
    electron_keys: [], app_domain: identity.appId, application_keys: [] };
  const beforeFile = path.join(base, 'before.json');
  fs.writeFileSync(beforeFile, JSON.stringify(before));
  for (const [index, [changed, related]] of [[ordinary, []], [npmCache, [npmCache]]].entries()) {
    const afterFile = path.join(base, `after-${index}.json`), diffFile = path.join(base, `diff-${index}.json`);
    fs.writeFileSync(afterFile, JSON.stringify({ ...before, entries: { ...before.entries, [changed]: { mtime_ns: 2 } } }));
    const result = spawnSync('python3', ['-B', path.join(ROOT, 'desktop/scripts/mac-home-guard.py'), 'compare', beforeFile, afterFile,
      diffFile, identity.internalName, identity.displayName, identity.appId], { encoding: 'utf8', timeout: 10_000 });
    assert.deepEqual(JSON.parse(fs.readFileSync(diffFile, 'utf8')).related.map(row => row.path), related, `related ${index}: ${result.stdout}\n${result.stderr}`);
    assert.equal(result.status === 0, related.length === 0, `status ${index}: ${result.stdout}\n${result.stderr}`);
  }
});

test('C012 records only the exact top-level Sogou directory without weakening other metadata gates', { skip: process.platform !== 'darwin' }, t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sogou-guard-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  const entry = path.join(home, '.sogouinput');
  const other = path.join(home, 'other');
  const original = { home, entries: { [entry]: { mtime_ns: 1 }, [other]: { mtime_ns: 1 } },
    electron_keys: [], app_domain: identity.appId, application_keys: [] };
  const absent = { ...original, entries: { [other]: { mtime_ns: 1 } } };
  const cases = [
    [original, { ...original, entries: { ...original.entries, [entry]: { mtime_ns: 2 } } }, true, 1],
    [original, absent, true, 1],
    [absent, original, true, 1],
    [original, original, true, 0],
    [absent, { ...original, entries: { ...original.entries, [`${entry}-other`]: { mtime_ns: 1 } } }, false, 1],
    [original, { ...original, entries: { ...original.entries, [path.join(home, 'other/.sogouinput')]: { mtime_ns: 1 } } }, false, 0],
    [original, { ...original, entries: { ...original.entries, [path.join(entry, 'child')]: { mtime_ns: 1 } } }, false, 0],
    [original, { ...original, entries: { [entry]: { mtime_ns: 1 } } }, false, 0],
  ];
  for (const [index, [before, after, accepted, recorded]] of cases.entries()) {
    const beforeFile = path.join(base, `before-${index}.json`);
    const afterFile = path.join(base, `after-${index}.json`);
    const difference = path.join(base, `diff-${index}.json`);
    fs.writeFileSync(beforeFile, JSON.stringify(before));
    fs.writeFileSync(afterFile, JSON.stringify(after));
    const result = spawnSync('python3', ['-B', path.join(ROOT, 'desktop/scripts/mac-home-guard.py'), 'compare', beforeFile, afterFile,
      difference, identity.internalName, identity.displayName, identity.appId], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status === 0, accepted, `${index}: ${result.stdout}\n${result.stderr}`);
    const diff = JSON.parse(fs.readFileSync(difference, 'utf8'));
    assert.equal(diff.sogouinput_changes.length, recorded);
    assert.equal(diff.all_metadata_changes.filter(row => row.path === entry).length, recorded);
    assert.ok(!diff.added.includes(entry));
    assert.ok(!diff.removed.includes(entry));
  }
});

test('C011 records only the project tree under the workshop and keeps gating everything else there', { skip: process.platform !== 'darwin' }, t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'projects-guard-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  const workshop = path.join(home, 'mousecrew');
  const projects = path.join(workshop, 'projects');
  const project = path.join(projects, 'mousecrew/两条线/线框-v1.html');
  const other = path.join(workshop, 'entry');
  const nearMiss = path.join(workshop, 'projects-x');
  const nested = path.join(workshop, 'agents/skills/demo');
  const original = { home, entries: { [projects]: { mtime_ns: 1 }, [project]: { mtime_ns: 1 }, [other]: { mtime_ns: 1 }, [nearMiss]: { mtime_ns: 1 }, [nested]: { mtime_ns: 1 } },
    electron_keys: [], app_domain: identity.appId, application_keys: [] };
  const cases = [
    [original, { ...original, entries: { ...original.entries, [projects]: { mtime_ns: 2 } } }, true, 1],
    [original, { ...original, entries: { ...original.entries, [project]: { mtime_ns: 2 } } }, true, 1],
    [original, { ...original, entries: { ...original.entries, [path.join(projects, 'new-project/doc.md')]: { mtime_ns: 1 } } }, true, 1],
    [original, { ...original, entries: { ...original.entries, [other]: { mtime_ns: 2 } } }, false, 0],
    [original, { ...original, entries: { ...original.entries, [nearMiss]: { mtime_ns: 2 } } }, false, 0],
    [original, { ...original, entries: { ...original.entries, [nested]: { mtime_ns: 2 } } }, false, 0],
    [original, original, true, 0],
  ];
  for (const [index, [before, after, accepted, recorded]] of cases.entries()) {
    const beforeFile = path.join(base, `before-${index}.json`);
    const afterFile = path.join(base, `after-${index}.json`);
    const difference = path.join(base, `diff-${index}.json`);
    fs.writeFileSync(beforeFile, JSON.stringify(before));
    fs.writeFileSync(afterFile, JSON.stringify(after));
    const result = spawnSync('python3', ['-B', path.join(ROOT, 'desktop/scripts/mac-home-guard.py'), 'compare', beforeFile, afterFile,
      difference, identity.internalName, identity.displayName, identity.appId], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status === 0, accepted, `${index}: ${result.stdout}\n${result.stderr}`);
    const diff = JSON.parse(fs.readFileSync(difference, 'utf8'));
    assert.equal(diff.projects_data_changes.length, recorded);
    assert.ok(!diff.workshop.includes(project));
    assert.ok(!diff.added.some(key => key === projects || key.startsWith(`${projects}/`)));
    assert.ok(!diff.removed.some(key => key === projects || key.startsWith(`${projects}/`)));
  }
});

test('C004 records only the workshop commit store and keeps gating the rest of the workshop', { skip: process.platform !== 'darwin' }, t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'git-guard-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  const workshop = path.join(home, 'mousecrew');
  const gitDir = path.join(workshop, '.git');
  const object = path.join(gitDir, 'objects/8f/b8a2d3525817a1829c0f992169e0dfa81945a4');
  const head = path.join(gitDir, 'COMMIT_EDITMSG');
  const nearMiss = path.join(workshop, '.git-x');
  const other = path.join(workshop, 'entry');
  const original = { home, entries: { [gitDir]: { mtime_ns: 1 }, [head]: { mtime_ns: 1 }, [nearMiss]: { mtime_ns: 1 }, [other]: { mtime_ns: 1 } },
    electron_keys: [], app_domain: identity.appId, application_keys: [] };
  const cases = [
    [original, { ...original, entries: { ...original.entries, [gitDir]: { mtime_ns: 2 } } }, true, 1],
    [original, { ...original, entries: { ...original.entries, [head]: { mtime_ns: 2 } } }, true, 1],
    [original, { ...original, entries: { ...original.entries, [object]: { mtime_ns: 1 } } }, true, 1],
    [original, { ...original, entries: { ...original.entries, [nearMiss]: { mtime_ns: 2 } } }, false, 0],
    [original, { ...original, entries: { ...original.entries, [other]: { mtime_ns: 2 } } }, false, 0],
    [original, original, true, 0],
  ];
  for (const [index, [before, after, accepted, recorded]] of cases.entries()) {
    const beforeFile = path.join(base, `before-${index}.json`);
    const afterFile = path.join(base, `after-${index}.json`);
    const difference = path.join(base, `diff-${index}.json`);
    fs.writeFileSync(beforeFile, JSON.stringify(before));
    fs.writeFileSync(afterFile, JSON.stringify(after));
    const result = spawnSync('python3', ['-B', path.join(ROOT, 'desktop/scripts/mac-home-guard.py'), 'compare', beforeFile, afterFile,
      difference, identity.internalName, identity.displayName, identity.appId], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status === 0, accepted, `${index}: ${result.stdout}\n${result.stderr}`);
    const diff = JSON.parse(fs.readFileSync(difference, 'utf8'));
    assert.equal(diff.git_data_changes.length, recorded);
    assert.ok(!diff.workshop.some(row => row.path === gitDir || row.path.startsWith(`${gitDir}/`)));
    assert.ok(!diff.added.some(key => key === gitDir || key.startsWith(`${gitDir}/`)));
    assert.ok(!diff.removed.some(key => key === gitDir || key.startsWith(`${gitDir}/`)));
  }
});

test('Mac probe removes only system preferences and stops on unknown keys or unverified removal', { skip: process.platform !== 'darwin' }, t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pref-clean-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const program = `import importlib.util, json, os, pathlib, plistlib, shutil, sys, types
spec = importlib.util.spec_from_file_location('home_guard', sys.argv[1])
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)
home = pathlib.Path(sys.argv[2]) / 'home'
(home / 'Library/Preferences').mkdir(parents=True)
os.environ['HOME'] = str(home)
guard.pwd.getpwuid = lambda uid: types.SimpleNamespace(pw_dir=str(home))
domain = 'example.package-check'
pref = home / 'Library/Preferences' / (domain + '.plist')
calls = []
keep_domain = False
read_error = False
def run(args, **options):
    calls.append(args)
    if args[1] == 'delete':
        pref.unlink()
        return types.SimpleNamespace(returncode=0, stdout='', stderr='')
    if args[1] == 'read':
        if keep_domain:
            return types.SimpleNamespace(returncode=0, stdout='SHOULD_NOT_PRINT_VALUES', stderr='')
        return types.SimpleNamespace(returncode=1, stdout='', stderr='Permission denied' if read_error else 'Domain does not exist')
    if pref.exists():
        shutil.copyfile(pref, args[3])
    else:
        pathlib.Path(args[3]).write_bytes(plistlib.dumps({}))
    return types.SimpleNamespace(returncode=0, stdout='', stderr='')
guard.subprocess.run = run
root = pathlib.Path(sys.argv[2])
before = root / 'before.json'
before.write_text(json.dumps({'home': str(home), 'entries': {}, 'app_domain': domain, 'application_keys': []}))
pref.write_bytes(plistlib.dumps({key: 'SHOULD_NOT_PRINT_VALUES' for key in guard.SYSTEM_KEYS}))
guard.clean_preferences(root / 'allowed', domain, before)
assert not pref.exists()
assert json.loads((root / 'allowed/result.json').read_text())['removed'] is True
calls.clear()
guard.clean_preferences(root / 'absent', domain, before)
assert not calls
pref.write_bytes(plistlib.dumps({'unexpected': 'SHOULD_NOT_PRINT_VALUES'}))
try:
    guard.clean_preferences(root / 'unknown', domain, before)
except SystemExit:
    pass
else:
    raise AssertionError('unknown keys were accepted')
assert pref.exists()
assert not any(row[1] == 'delete' for row in calls)
pref.write_bytes(plistlib.dumps({'AppleTextDirection': 'SHOULD_NOT_PRINT_VALUES'}))
keep_domain = True
try:
    guard.clean_preferences(root / 'still-present', domain, before)
except RuntimeError:
    pass
else:
    raise AssertionError('unverified removal was accepted')
pref.write_bytes(plistlib.dumps({'AppleTextDirection': 'SHOULD_NOT_PRINT_VALUES'}))
keep_domain = False
read_error = True
try:
    guard.clean_preferences(root / 'unreadable', domain, before)
except RuntimeError:
    pass
else:
    raise AssertionError('readback error was accepted as an absent domain')
read_error = False
existing = root / 'existing-before.json'
existing.write_text(json.dumps({'home': str(home), 'entries': {str(pref): {}}, 'app_domain': domain, 'application_keys': ['real.user.setting']}))
calls.clear()
pref.write_bytes(plistlib.dumps({'real.user.setting': 'SHOULD_NOT_PRINT_VALUES', 'AppleTextDirection': 1}))
guard.clean_preferences(root / 'existing-retained', domain, existing)
assert pref.exists()
retained = json.loads((root / 'existing-retained/result.json').read_text())
assert retained['existed_before'] and not retained['removed']
assert not any(row[1] == 'delete' for row in calls)
for name, keys in [('existing-added-unknown', ['real.user.setting', 'unexpected']), ('existing-removed-key', ['AppleTextDirection'])]:
    calls.clear()
    pref.write_bytes(plistlib.dumps({key: 'SHOULD_NOT_PRINT_VALUES' for key in keys}))
    try:
        guard.clean_preferences(root / name, domain, existing)
    except SystemExit:
        pass
    else:
        raise AssertionError('pre-existing domain accepted invalid key changes')
    assert pref.exists()
    assert not any(row[1] == 'delete' for row in calls)
pref.unlink()
calls.clear()
try:
    guard.clean_preferences(root / 'existing-disappeared', domain, existing)
except RuntimeError:
    pass
else:
    raise AssertionError('pre-existing domain disappeared without a stop')
assert not calls
print('PREFERENCE_CLEANUP_CASES=9')
`;
  const result = spawnSync('python3', ['-B', '-c', program, path.join(ROOT, 'desktop/scripts/mac-home-guard.py'), base], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(result.stdout.includes('PREFERENCE_CLEANUP_CASES=9'));
  assert.ok(!result.stdout.includes('SHOULD_NOT_PRINT_VALUES'));
});

test('the Windows half only adds NSIS parameters to the shared config and keeps identity in one place', () => {
  const win = require('../desktop/build/win.cjs');
  assert.deepEqual(win.win.target, [{ target: 'nsis', arch: ['x64'] }]);
  for (const key of ['icon', 'certificateFile', 'certificatePassword', 'sign', 'signingHashAlgorithms']) assert.equal(win.win[key], undefined, key);
  assert.equal(win.nsis.oneClick, true);
  assert.equal(win.nsis.perMachine, false);
  assert.equal(win.nsis.allowElevation, false);
  assert.equal(win.nsis.deleteAppDataOnUninstall, false);
  assert.equal(win.nsis.include, 'installer.nsh');
  assert.equal(builder.win, undefined);
  assert.equal(builder.nsis, undefined);
  assert.ok(!['appId', 'productName', identity.appId.split('.').slice(0, 2).join('.')]
    .some(word => fs.readFileSync(path.join(ROOT, 'desktop/build/win.cjs'), 'utf8').includes(word)));
  assert.equal(require('../desktop/package.json').scripts['package:win'], 'node scripts/package-win.cjs');
  const hook = fs.readFileSync(path.join(ROOT, 'desktop/build/installer.nsh'), 'utf8');
  assert.match(hook, /!macro customUnInstall/);
  assert.match(hook, /RMDir \/r "\$LOCALAPPDATA\\\$\{APP_PACKAGE_NAME\}-updater"/);
});

test('the content gate requires the bundled ConPTY files next to the Windows pty binary', t => {
  const { base } = fixture(t);
  const stage = path.join(base, 'stage');
  const runtime = path.join(base, 'runtime');
  const dependencies = { '@earendil-works/pi-coding-agent': '1.4.0', '@narumitw/pi-usage': '0.68.1', 'node-pty': '1.1.0' };
  fs.mkdirSync(stage, { recursive: true });
  fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ name: 'stage', version }));
  fs.mkdirSync(path.join(stage, 'desktop'), { recursive: true });
  fs.writeFileSync(path.join(stage, 'desktop/package.json'), JSON.stringify({ dependencies }));
  for (const [name, revision] of Object.entries(dependencies)) {
    const manifest = path.join(stage, 'desktop/node_modules', name, 'package.json');
    fs.mkdirSync(path.dirname(manifest), { recursive: true });
    fs.writeFileSync(manifest, JSON.stringify({ name: name.split('/').at(-1), version: revision }));
  }
  for (const name of ['src/server.js', 'bin/mousecrew-recall', 'kit/entry', 'node_modules/root/package.json',
    'desktop/main/AppIdentity.js', 'desktop/renderer/dist/index.html', 'desktop/renderer/dist-mobile/index.html',
    'desktop/renderer/dist/THIRD-PARTY-NOTICES.txt', 'desktop/renderer/dist-mobile/THIRD-PARTY-NOTICES.txt']) {
    const file = path.join(stage, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'fixture');
  }
  const prebuild = path.join(stage, 'desktop/node_modules/node-pty/prebuilds/win32-x64');
  fs.mkdirSync(prebuild, { recursive: true });
  fs.writeFileSync(path.join(prebuild, 'pty.node'), 'fixture');
  const resources = path.join(base, 'resources');
  fs.mkdirSync(resources, { recursive: true });
  fs.writeFileSync(path.join(resources, 'app-update.yml'), 'provider: github\nowner: Rina-nagi\nrepo: pitapat\nupdaterCacheDirName: mousecrew-updater\n');
  fs.cpSync(stage, runtime, { recursive: true });
  const packageContents = require('../desktop/scripts/package-contents.cjs');
  const input = { resources, runtime, stage, platform: 'win32', arch: 'x64' };
  assert.throws(() => packageContents(input), /node-pty must ship conpty\/conpty\.dll/);
  fs.mkdirSync(path.join(prebuild, 'conpty'));
  fs.writeFileSync(path.join(prebuild, 'conpty/conpty.dll'), 'fixture');
  fs.cpSync(prebuild, path.join(runtime, 'desktop/node_modules/node-pty/prebuilds/win32-x64'), { recursive: true });
  assert.throws(() => packageContents(input), /node-pty must ship conpty\/OpenConsole\.exe/);
  fs.writeFileSync(path.join(prebuild, 'conpty/OpenConsole.exe'), 'fixture');
  fs.cpSync(prebuild, path.join(runtime, 'desktop/node_modules/node-pty/prebuilds/win32-x64'), { recursive: true });
  assert.equal(packageContents(input).length, 3);
});

test('the Windows update metadata is checked against the final installer bytes', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'win-update-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const artifacts = path.join(base, 'artifacts');
  const evidence = path.join(base, 'evidence');
  fs.mkdirSync(artifacts);
  fs.mkdirSync(evidence);
  const name = `${identity.displayName}-${version}-win-x64.exe`;
  const exe = path.join(artifacts, name);
  fs.writeFileSync(exe, Buffer.alloc(4096, 7));
  const { buildBlockMap } = require('../desktop/node_modules/app-builder-lib/out/targets/blockmap/blockmap');
  const expected = path.join(evidence, `${name}.expected-blockmap`);
  const fresh = await buildBlockMap(exe, 'gzip', expected);
  fs.copyFileSync(expected, `${exe}.blockmap`);
  const verifyWindowsUpdate = require('../desktop/scripts/verify-win-update.cjs');
  const write = files => fs.writeFileSync(path.join(artifacts, 'latest.yml'),
    require('../desktop/node_modules/js-yaml').dump({ version, files, path: name, sha512: fresh.sha512, releaseDate: '2026-11-15T00:00:00.000Z' }));
  write([{ url: name, sha512: fresh.sha512, size: fresh.size }]);
  const result = await verifyWindowsUpdate({ artifacts, evidence });
  assert.equal(result.exeName, name);
  assert.equal(result.exeBytes, 4096);
  write([{ url: name, sha512: fresh.sha512, size: fresh.size + 1 }]);
  await assert.rejects(() => verifyWindowsUpdate({ artifacts, evidence }), /size does not match/);
  write([{ url: name, sha512: 'wrong', size: fresh.size }]);
  await assert.rejects(() => verifyWindowsUpdate({ artifacts, evidence }), /sha512 does not match/);
  write([{ url: name, sha512: fresh.sha512, size: fresh.size }]);
  fs.writeFileSync(path.join(artifacts, 'latest.yml'), `version: ${version}\npath: ${name}\nfiles:\n  - url: https://github.com/Rina-nagi/sample-private/releases/download/v1/${name}\n    sha512: ${fresh.sha512}\n    size: ${fresh.size}\n`);
  await assert.rejects(() => verifyWindowsUpdate({ artifacts, evidence }), /real publish address/);
  fs.writeFileSync(path.join(artifacts, 'latest.yml'), require('../desktop/node_modules/js-yaml').dump({ version,
    files: [{ url: name, sha512: fresh.sha512, size: fresh.size }], path: name, sha512: fresh.sha512 }));
  fs.rmSync(`${exe}.blockmap`);
  await assert.rejects(() => verifyWindowsUpdate({ artifacts, evidence }), /blockmap is missing/);
});

test('staging drops sourcemaps, type declarations and package docs but keeps licence files', { skip: !['darwin', 'win32'].includes(process.platform) }, t => {
  const { base, root } = fixture(t);
  const install = (executable, args, options) => {
    productionInstall([], true)(executable, args, options);
    const modules = path.join(options.cwd, 'node_modules');
    if (path.basename(options.cwd) === 'desktop') {
      for (const platform of ['foreign-arch', `${process.platform}-${process.arch}`]) fs.mkdirSync(path.join(modules, 'node-pty/prebuilds', platform), { recursive: true });
      fs.writeFileSync(path.join(modules, 'node-pty/prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper'), 'fixture');
    }
    fs.mkdirSync(path.join(modules, 'pkg'), { recursive: true });
    for (const name of ['index.js', 'index.js.map', 'index.d.ts', 'index.d.mts', 'index.d.cts', 'README.md', 'CHANGELOG.md', 'LICENSE', 'LICENSE.md', 'NOTICE.md', 'COPYING.txt']) {
      fs.writeFileSync(path.join(modules, 'pkg', name), 'fixture');
    }
  };
  const destination = path.join(base, 'stage');
  stageFixture(root, install)({ destination, platform: process.platform, arch: process.arch, npmCli: process.execPath });
  const modules = path.join(destination, 'node_modules/pkg');
  for (const name of ['index.js', 'LICENSE', 'LICENSE.md', 'NOTICE.md', 'COPYING.txt']) assert.ok(fs.existsSync(path.join(modules, name)), name);
  for (const name of ['index.js.map', 'index.d.ts', 'index.d.mts', 'index.d.cts', 'README.md', 'CHANGELOG.md']) assert.ok(!fs.existsSync(path.join(modules, name)), name);
});
