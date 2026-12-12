const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync, spawnSync } = require('node:child_process');
const serverBundle = require('../desktop/main/serverBundle');
const validateServerBundle = require('../desktop/main/validateServerBundle');
const nodePin = require('../desktop/scripts/server-node.cjs');

const ROOT = path.resolve(__dirname, '..');
const SOURCE = fs.readFileSync(path.join(ROOT, 'desktop/scripts/package-server.cjs'), 'utf8');
const VERSION = '1.0.0';
const NAMES = serverBundle.forVersion(VERSION);
const GIT = ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid'];
const MAC_ONLY = process.platform !== 'darwin' && '出包脚本只在 Mac 上跑，给 tar 的 --no-mac-metadata 别的系统的 tar 不认';
// Windows 自带的 bsdtar 在 System32；Git Bash 的 PATH 先找到的是 GNU tar，它把 -f D:\… 里的 D: 当远程主机。
const TAR = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';

function write(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, mode ? { mode } : undefined);
  if (mode) fs.chmodSync(file, mode);
}

function fakeNode(base) {
  const folder = path.join(base, 'node-src');
  const top = path.join(folder, nodePin.stem);
  write(path.join(top, 'bin/node'), '#!/bin/sh\nexit 0\n', 0o755);
  write(path.join(top, 'lib/node_modules/npm/bin/npm-cli.js'), '// npm\n');
  write(path.join(top, 'lib/node_modules/corepack/package.json'), '{}');
  fs.symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', path.join(top, 'bin/npm'));
  fs.symlinkSync('npm-cli.js', path.join(top, 'bin/npx'));
  fs.symlinkSync('../lib/node_modules/corepack/package.json', path.join(top, 'bin/corepack'));
  write(path.join(top, 'include/node/node.h'), 'header');
  write(path.join(top, 'share/doc/readme.md'), 'docs');
  const file = path.join(base, 'node.tar.xz');
  execFileSync(TAR, ['-cJf', file, '-C', folder, nodePin.stem]);
  return { file, sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
}

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'server-bundle-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'source');
  write(path.join(root, 'package.json'), JSON.stringify({ name: 'source', version: VERSION }));
  write(path.join(root, 'package-lock.json'), '{}');
  write(path.join(root, 'LICENSE'), 'license');
  write(path.join(root, 'NOTICE'), 'notice');
  for (const dir of ['src', 'kit', 'skills', 'bin']) write(path.join(root, dir, 'entry.js'), `${dir}\n`);
  write(path.join(root, 'desktop/package.json'),
    JSON.stringify({ name: 'source-desktop', dependencies: { '@earendil-works/pi-coding-agent': '1.4.0' } }));
  write(path.join(root, 'desktop/package-lock.json'), '{}');
  write(path.join(root, 'desktop/scripts/package-candidate.cjs'), fs.readFileSync(path.join(ROOT, 'desktop/scripts/package-candidate.cjs')));
  const npmCli = path.join(base, 'npm-cli.js');
  write(npmCli, '// fake npm entry\n');
  git(root, ['init', '-q']);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '--no-gpg-sign', '-m', 'fixture']);
  const head = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  return { base, root, npmCli, head, node: fakeNode(base), output: path.join(base, 'out') };
}

function git(root, args) {
  execFileSync('git', ['-C', root, ...GIT, ...args], { stdio: 'ignore' });
}
function installServer(nm, missing) {
  if (!missing.includes('keyring')) write(path.join(nm, '@napi-rs/keyring-linux-x64-gnu/keyring.linux-x64-gnu.node'), 'native');
  if (!missing.includes('recheck')) write(path.join(nm, 'recheck-linux-x64/index.js'), 'recheck');
  for (const file of ['sherpa-onnx.node', 'libonnxruntime.so', 'libsherpa-onnx-c-api.so']) {
    if (!missing.includes('sherpa') && !missing.includes(file)) write(path.join(nm, 'sherpa-onnx-linux-x64', file), 'native');
  }
  write(path.join(nm, 'recheck-jar/recheck.jar'), 'jar');
  write(path.join(nm, 'some-package/index.js.map'), 'map');
  write(path.join(nm, 'some-package/index.d.ts'), 'types');
  write(path.join(nm, 'some-package/README.md'), 'docs');
  write(path.join(nm, 'some-package/LICENSE.md'), 'license');
}

function installPi(nm, missing) {
  write(path.join(nm, '@earendil-works/pi-coding-agent/dist/cli.js'), 'cli');
  write(path.join(nm, '@narumitw/pi-usage/index.js'), 'usage');
  write(path.join(nm, 'node-pty/package.json'), '{}');
  fs.mkdirSync(path.join(nm, '.bin'), { recursive: true });
  if (!missing.includes('pi')) fs.symlinkSync('../@earendil-works/pi-coding-agent/dist/cli.js', path.join(nm, '.bin/pi'));
}

function mobileBuild(args, missing) {
  const out = args[args.indexOf('--outDir') + 1];
  fs.mkdirSync(out, { recursive: true });
  if (!missing.includes('mobile')) write(path.join(out, 'index.html'), '<html></html>');
  write(path.join(out, 'splash.js'), 'splash');
}

function runPackage(fixture, { missing = [], nodeFile, cli = false } = {}) {
  const calls = [];
  const install = (args, cwd) => {
    const nm = path.join(cwd, 'node_modules');
    calls.push({ args: [...args], cwd });
    if (path.basename(cwd) === 'server') installServer(nm, missing);
    else installPi(nm, missing);
  };
  const exec = (file, args, options = {}) => {
    if (file === 'tar') { spawnSync(TAR, args, { stdio: 'inherit' }); return; }
    if (file === 'curl') { fs.copyFileSync(nodeFile || fixture.node.file, args[args.indexOf('--output') + 1]); return; }
    assert.equal(file, process.execPath);
    if (args[0].endsWith('vite.js')) { mobileBuild(args, missing); return; }
    assert.equal(args[0], fixture.npmCli);
    install(args, options.cwd);
  };
  const errors = [];
  const context = {
    module: { exports: {} },
    __dirname: path.join(fixture.root, 'desktop/scripts'),
    process: { env: { ...process.env, npm_execpath: fixture.npmCli }, platform: 'darwin', execPath: process.execPath,
      argv: ['node', 'package-server.cjs', fixture.output, VERSION] },
    console: { log() {}, error: message => errors.push(String(message)) },
  };
  const resolver = name => {
    if (name === '../main/serverBundle') return serverBundle;
    if (name === '../main/validateServerBundle') return validateServerBundle;
    if (name === './package-candidate.cjs') return require(path.join(fixture.root, 'desktop/scripts/package-candidate.cjs'));
    if (name === './package-directory.cjs') return require('../desktop/scripts/package-directory.cjs');
    if (name === './prune-runtime-only-files.cjs') return require('../desktop/scripts/prune-runtime-only-files.cjs');
    if (name === './server-node.cjs') return { ...nodePin, sha256: fixture.node.sha256 };
    if (name === 'node:child_process') return { execFileSync: exec };
    return require(name);
  };
  if (cli) resolver.main = context.module;
  context.require = resolver;
  vm.runInNewContext(SOURCE, context);
  const result = cli ? null : context.module.exports(fixture.output, VERSION);
  return { result, calls, exitCode: context.process.exitCode, errors };
}

function sizeOf(directory) {
  let total = 0;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    total += entry.isDirectory() ? sizeOf(file) : fs.lstatSync(file).size;
  }
  return total;
}

function extracted(fixture) {
  const target = path.join(fixture.base, 'unpacked');
  fs.mkdirSync(target, { recursive: true });
  execFileSync(TAR, ['-xJf', path.join(fixture.output, NAMES.archive), '-C', target]);
  return { target, bundle: path.join(target, NAMES.stem) };
}

test('出包：tar 里是包该有的样子，BUNDLE.json 和 .json 都过核', { skip: MAC_ONLY }, async t => {
  const f = fixture(t);
  const { result, calls } = runPackage(f);
  assert.ok(fs.existsSync(path.join(f.output, NAMES.archive)));
  assert.ok(fs.existsSync(path.join(f.output, NAMES.manifest)));
  assert.equal(result.sha256, crypto.createHash('sha256').update(fs.readFileSync(path.join(f.output, NAMES.archive))).digest('hex'));
  assert.equal(result.size, fs.statSync(path.join(f.output, NAMES.archive)).size);

  const { target, bundle } = extracted(f);
  assert.deepEqual(fs.readdirSync(target), [NAMES.stem], 'tar 顶层就一个同名文件夹');
  assert.deepEqual(fs.readdirSync(bundle).sort(), ['BUNDLE.json', 'node', 'pi', 'server']);
  assert.ok(fs.statSync(path.join(bundle, 'node/bin/node')).mode & 0o111, '包里的 node 是可执行的');
  for (const entry of ['LICENSE', 'NOTICE']) assert.ok(fs.existsSync(path.join(bundle, 'server', entry)), entry);
  assert.ok(fs.existsSync(path.join(bundle, 'server/src/entry.js')));
  assert.ok(fs.existsSync(path.join(bundle, 'server/kit/entry.js')));
  assert.ok(fs.existsSync(path.join(f.root, 'skills/entry.js')));
  assert.equal(fs.existsSync(path.join(bundle, 'server/skills')), false);
  assert.ok(fs.existsSync(path.join(bundle, 'server/desktop/renderer/dist-mobile/index.html')));

  for (const gone of ['node/bin/npm', 'node/bin/npx', 'node/bin/corepack', 'node/lib/node_modules', 'node/include', 'node/share',
    'server/node_modules/recheck-jar', 'server/node_modules/some-package/index.js.map', 'server/node_modules/some-package/index.d.ts',
    'server/node_modules/some-package/README.md', 'pi/node_modules/node-pty']) {
    assert.equal(fs.existsSync(path.join(bundle, gone)), false, `${gone} 该剪掉`);
  }
  assert.ok(fs.existsSync(path.join(bundle, 'server/node_modules/some-package/LICENSE.md')), '许可证不能剪');
  assert.ok(fs.existsSync(path.join(bundle, 'server/node_modules/@napi-rs/keyring-linux-x64-gnu/keyring.linux-x64-gnu.node')));
  for (const file of ['sherpa-onnx.node', 'libonnxruntime.so', 'libsherpa-onnx-c-api.so']) {
    assert.ok(fs.existsSync(path.join(bundle, 'server/node_modules/sherpa-onnx-linux-x64', file)));
  }

  const piBin = path.join(bundle, 'pi/node_modules/.bin/pi');
  assert.ok(fs.lstatSync(piBin).isSymbolicLink());
  assert.equal(path.isAbsolute(fs.readlinkSync(piBin)), false, 'pi 的入口是相对链接');
  assert.ok(fs.existsSync(fs.realpathSync(piBin)), '解到别的目录也照样指得到');

  const embedded = validateServerBundle(fs.readFileSync(path.join(bundle, 'BUNDLE.json'), 'utf8'), { ...NAMES, commit: f.head }, true);
  assert.equal(embedded.node, nodePin.version);
  assert.equal(embedded.pi, '1.4.0');
  assert.equal(embedded.commit, f.head);

  const manifest = validateServerBundle(fs.readFileSync(path.join(f.output, NAMES.manifest), 'utf8'), { ...NAMES, commit: f.head });
  assert.equal(manifest.sha256, result.sha256);
  assert.equal(manifest.size, result.size);
  assert.equal(manifest.unpackedSize, sizeOf(bundle), '解开后的大小按包里的文件累计');

  assert.ok(fs.existsSync(path.join(bundle, 'server/desktop/renderer/dist-mobile/splash.js')));
  assert.deepEqual(calls.map(call => path.basename(call.cwd)).sort(), ['pi', 'server']);
  for (const call of calls) assert.ok(call.args.includes('--os=linux') && call.args.includes('--libc=glibc'), '两次装都带 libc');
});

test('Node 的包指纹对不上就停，不出半个包', async t => {
  const f = fixture(t);
  const tampered = path.join(f.base, 'tampered.tar.xz');
  write(tampered, 'not the pinned node');
  assert.throws(() => runPackage(f, { nodeFile: tampered }), /Node 22\.23\.5 的包指纹对不上/);
  assert.equal(fs.existsSync(path.join(f.output, NAMES.archive)), false);
  assert.equal(fs.existsSync(path.join(f.output, NAMES.manifest)), false);
});

for (const [label, missing, message] of [
  ['装完没有 @napi-rs/keyring-linux-x64-gnu 的原生件', ['keyring'], /@napi-rs\/keyring-linux-x64-gnu/],
  ['装完没有 recheck-linux-x64', ['recheck'], /recheck-linux-x64/],
  ['装完没有 sherpa 平台包', ['sherpa'], /sherpa-onnx-linux-x64/],
  ['装完没有 sherpa 原生件', ['sherpa-onnx.node'], /sherpa-onnx\.node/],
  ['装完没有 onnxruntime 共享库', ['libonnxruntime.so'], /libonnxruntime\.so/],
  ['装完没有 sherpa 共享库', ['libsherpa-onnx-c-api.so'], /libsherpa-onnx-c-api\.so/],
  ['没有手机页', ['mobile'], /dist-mobile\/index\.html/],
  ['没有 pi 的入口', ['pi'], /pi\/node_modules\/\.bin\/pi/],
]) {
  test(`${label}就停，不出半个包`, async t => {
    const f = fixture(t);
    assert.throws(() => runPackage(f, { missing }), message);
    assert.equal(fs.existsSync(path.join(f.output, NAMES.archive)), false);
    assert.equal(fs.existsSync(path.join(f.output, NAMES.manifest)), false);
  });
}

test('从 npm 入口跑：出好的退 0，出错退 1 说人话、不甩栈', { skip: MAC_ONLY }, async t => {
  const good = fixture(t);
  const ok = runPackage(good, { cli: true });
  assert.equal(ok.exitCode, undefined);
  assert.deepEqual(ok.errors, []);
  assert.ok(fs.existsSync(path.join(good.output, NAMES.archive)), '入口跑完要有包');
  const bad = fixture(t);
  const failed = runPackage(bad, { cli: true, missing: ['keyring'] });
  assert.equal(failed.exitCode, 1);
  assert.match(failed.errors.join('\n'), /@napi-rs\/keyring-linux-x64-gnu/);
  assert.doesNotMatch(failed.errors.join('\n'), /\n +at /, '错误不该甩栈');
});

test('BUNDLE.json 和 .json 里的 commit 就是这棵树的 HEAD', { skip: MAC_ONLY }, async t => {
  const f = fixture(t);
  const { result } = runPackage(f);
  const head = execFileSync('git', ['-C', f.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const { bundle } = extracted(f);
  assert.equal(JSON.parse(fs.readFileSync(path.join(bundle, 'BUNDLE.json'), 'utf8')).commit, head);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.output, NAMES.manifest), 'utf8')).commit, head);
  assert.equal(result.candidate, head);
});

test('工作区不干净就不出包，一个文件也不写', async t => {
  const f = fixture(t);
  write(path.join(f.root, 'stray.txt'), 'x');
  assert.throws(() => runPackage(f), /Packaging requires a committed, clean candidate/);
  assert.equal(fs.existsSync(f.output), false, '树不干净时一个文件也不该写');
});
