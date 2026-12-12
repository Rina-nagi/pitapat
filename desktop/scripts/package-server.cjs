for (const key of ['GH_TOKEN', 'GITHUB_TOKEN']) delete process.env[key];

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const serverBundle = require('../main/serverBundle');
const validateServerBundle = require('../main/validateServerBundle');
const packageCandidate = require('./package-candidate.cjs');
const packageDirectory = require('./package-directory.cjs');
const pruneRuntimeOnlyFiles = require('./prune-runtime-only-files.cjs');
const nodeRuntime = require('./server-node.cjs');

const root = path.resolve(__dirname, '..', '..');
const SERVER_ENTRIES = ['package.json', 'package-lock.json', 'LICENSE', 'NOTICE', 'src', 'kit', 'bin'];
const NODE_DROPPED = ['bin/npm', 'bin/npx', 'bin/corepack', 'lib/node_modules', 'include', 'share'];

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function run(file, args, options = {}) {
  execFileSync(file, args, { cwd: root, stdio: 'inherit', ...options });
}

function install(directory, npmCli) {
  run(process.execPath, [npmCli, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund',
    '--os=linux', '--cpu=x64', '--libc=glibc', '--registry=https://registry.npmjs.org'], { cwd: directory });
}

function buildMobile(server) {
  run(process.execPath, [path.join(root, 'desktop/node_modules/vite/bin/vite.js'), 'build',
    '--config', path.join(root, 'desktop/renderer/vite.mobile.config.mjs'),
    '--outDir', path.join(server, 'desktop/renderer/dist-mobile')]);
}

function downloadNode(destination) {
  run('curl', ['--fail', '--silent', '--show-error', '--location', '--retry', '2', '--output', destination, nodeRuntime.url]);
  const digest = sha256(destination);
  if (digest !== nodeRuntime.sha256) throw new Error(`Node ${nodeRuntime.version} 的包指纹对不上：要 ${nodeRuntime.sha256}，下到 ${digest}`);
}

function unpackNode(archive, stage, destination) {
  run('tar', ['-xJf', archive, '-C', stage]);
  const unpacked = path.join(stage, nodeRuntime.stem);
  if (!fs.existsSync(path.join(unpacked, 'bin/node'))) throw new Error(`Node 的包里没有 bin/node：${unpacked}`);
  fs.renameSync(unpacked, destination);
}

function pruneNode(node) {
  for (const relative of NODE_DROPPED) fs.rmSync(path.join(node, relative), { recursive: true, force: true });
}

function hasNativeFile(directory) {
  if (!fs.existsSync(directory)) return false;
  return fs.readdirSync(directory).some(name => name.endsWith('.node'));
}

function missingParts(bundleRoot) {
  const server = path.join(bundleRoot, 'server'), pi = path.join(bundleRoot, 'pi');
  const missing = [];
  if (!hasNativeFile(path.join(server, 'node_modules/@napi-rs/keyring-linux-x64-gnu'))) missing.push('@napi-rs/keyring-linux-x64-gnu 的原生件');
  for (const file of ['sherpa-onnx.node', 'libonnxruntime.so', 'libsherpa-onnx-c-api.so']) {
    if (!fs.existsSync(path.join(server, 'node_modules/sherpa-onnx-linux-x64', file))) missing.push(`sherpa-onnx-linux-x64/${file}`);
  }
  if (!fs.existsSync(path.join(server, 'node_modules/recheck-linux-x64'))) missing.push('recheck-linux-x64');
  if (!fs.existsSync(path.join(server, 'desktop/renderer/dist-mobile/index.html'))) missing.push('手机页 dist-mobile/index.html');
  const piBin = path.join(pi, 'node_modules/.bin/pi');
  const link = fs.lstatSync(piBin, { throwIfNoEntry: false });
  if (!link || !link.isSymbolicLink() || path.isAbsolute(fs.readlinkSync(piBin))) missing.push('pi/node_modules/.bin/pi 的相对链接');
  return missing;
}

function unpackedSize(directory) {
  let total = 0;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    total += entry.isDirectory() ? unpackedSize(file) : fs.lstatSync(file).size;
  }
  return total;
}

function piVersion() {
  const desktop = JSON.parse(fs.readFileSync(path.join(root, 'desktop/package.json'), 'utf8'));
  const version = desktop.dependencies['@earendil-works/pi-coding-agent'];
  if (!version) throw new Error('desktop/package.json 里没有 pi 的版本。');
  return version;
}

function fillBundle(bundleRoot, names, candidate) {
  const server = path.join(bundleRoot, 'server'), pi = path.join(bundleRoot, 'pi');
  const download = path.join(path.dirname(bundleRoot), `${nodeRuntime.stem}.tar.xz`);
  downloadNode(download);
  unpackNode(download, path.dirname(bundleRoot), path.join(bundleRoot, 'node'));
  fs.rmSync(download);
  for (const entry of SERVER_ENTRIES) fs.cpSync(path.join(root, entry), path.join(server, entry), { recursive: true });
  const npmCli = process.env.npm_execpath;
  install(server, npmCli);
  buildMobile(server);
  for (const entry of ['package.json', 'package-lock.json']) fs.cpSync(path.join(root, 'desktop', entry), path.join(pi, entry));
  install(pi, npmCli);
  fs.rmSync(path.join(pi, 'node_modules/node-pty'), { recursive: true, force: true });
  for (const destination of [server, pi]) {
    const pruned = pruneRuntimeOnlyFiles(destination);
    console.log(`PRUNED ${path.basename(destination)} sourcemaps=${pruned.sourcemaps} types=${pruned.types} docs=${pruned.docs}`);
  }
  fs.rmSync(path.join(server, 'node_modules/recheck-jar'), { recursive: true, force: true });
  pruneNode(path.join(bundleRoot, 'node'));
  const missing = missingParts(bundleRoot);
  if (missing.length) throw new Error(`后台包缺了 ${missing.join('、')}，不出半个包`);
  return { name: names.name, version: names.version, platform: names.platform, arch: names.arch,
    node: nodeRuntime.version, pi: piVersion(), commit: candidate };
}

function packageServer(output, version) {
  if (process.platform !== 'darwin') throw new Error('出 Linux 后台包只在这台 Mac 上跑。');
  const names = serverBundle.forVersion(version);
  const npmCli = process.env.npm_execpath;
  if (!npmCli || !path.isAbsolute(npmCli) || !fs.statSync(npmCli).isFile()) throw new Error('Run through npm run package:server.');
  const candidate = packageCandidate(process.env);
  packageDirectory(output, root);
  const started = Date.now();
  fs.mkdirSync(output, { mode: 0o700 });
  const bundleRoot = path.join(output, 'stage', names.stem);
  fs.mkdirSync(path.join(bundleRoot, 'server'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(bundleRoot, 'pi'), { recursive: true, mode: 0o700 });
  const bundle = fillBundle(bundleRoot, names, candidate);
  validateServerBundle(JSON.stringify(bundle), { ...names, commit: candidate }, true);
  fs.writeFileSync(path.join(bundleRoot, 'BUNDLE.json'), `${JSON.stringify(bundle, null, 2)}\n`, { mode: 0o600 });
  const archive = path.join(output, names.archive);
  run('tar', ['--no-xattrs', '--no-mac-metadata', '-cJf', archive, '-C', path.dirname(bundleRoot), names.stem],
    { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  const manifest = { ...bundle, sha256: sha256(archive), size: fs.statSync(archive).size, unpackedSize: unpackedSize(bundleRoot) };
  const checked = validateServerBundle(JSON.stringify(manifest), { ...names, commit: candidate });
  fs.writeFileSync(path.join(output, names.manifest), `${JSON.stringify(checked, null, 2)}\n`, { mode: 0o600 });
  const result = { candidate, version, archive, manifest: path.join(output, names.manifest),
    sha256: manifest.sha256, size: manifest.size, unpackedSize: manifest.unpackedSize, durationMs: Date.now() - started };
  fs.writeFileSync(path.join(output, 'result.json'), `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  console.log(`SERVER_PACKAGE_READY candidate=${candidate} archive=${archive} size=${manifest.size} duration_ms=${result.durationMs}`);
  return result;
}

module.exports = packageServer;

if (require.main === module) {
  if (process.argv.length !== 4) {
    console.error('Usage: npm run package:server -- <fresh-absolute-output> <版本>');
    process.exitCode = 1;
  } else {
    try {
      packageServer(...process.argv.slice(2));
    } catch (error) {
      console.error(error.message || error.stack);
      process.exitCode = 1;
    }
  }
}
