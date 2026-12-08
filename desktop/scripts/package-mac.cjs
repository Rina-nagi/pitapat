for (const key of ['GH_TOKEN', 'GITHUB_TOKEN']) delete process.env[key];

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const identity = require('../main/AppIdentity');
const common = require('../build/builder.cjs');
const mac = require('../build/mac.cjs');
const packageDirectory = require('./package-directory.cjs');
const packageCandidate = require('./package-candidate.cjs');
const macTools = require('./mac-tools.cjs');
const verifyMacPackage = require('./verify-mac-package.cjs');

async function packageMac(output, privateCache) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('Build on an Apple Silicon Mac.');
  const home = os.userInfo().homedir;
  if (process.env.HOME !== home) throw new Error('Run package:mac with the real HOME; it isolates builds and App verification itself.');
  const root = path.resolve(__dirname, '../..');
  const bootEnv = { HOME: home, PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8' };
  const candidate = packageCandidate(bootEnv);
  packageDirectory(output, root);
  if (typeof privateCache !== 'string' || !path.isAbsolute(privateCache) || fs.lstatSync(privateCache).isSymbolicLink()) throw new Error('Pass an existing absolute private cache directory, not a symbolic link.');
  const cache = fs.realpathSync(privateCache);
  const parent = fs.realpathSync(path.dirname(output));
  if (cache !== parent) throw new Error('The fresh output directory must be a direct child of the explicit private cache directory.');
  const destination = path.join(parent, path.basename(output));
  const npmCli = process.env.npm_execpath;
  if (!npmCli || !path.isAbsolute(npmCli) || !fs.statSync(npmCli).isFile()) throw new Error('Run through npm run package:mac.');
  const workflow = path.join(root, 'bin/mousecrew-tool');
  for (const [file, mode] of [
    [workflow, fs.constants.X_OK],
    [path.join(root, 'kit/tools/test-run.py'), fs.constants.R_OK],
    [path.join(root, 'kit/tools/timeout.py'), fs.constants.R_OK],
  ]) fs.accessSync(file, mode);
  fs.mkdirSync(destination, { mode: 0o700 });
  const control = path.join(destination, 'control');
  fs.mkdirSync(control, { mode: 0o700 });
  const tools = macTools({ evidence: control, cache, candidate, identity });
  const started = Date.now();
  function isolated(phase, args, seconds) {
    const variables = ['electron_config_cache', 'npm_config_cache', 'npm_config_devdir', 'ELECTRON_GYP_DIR', 'XDG_CACHE_HOME'];
    const supplied = variables.flatMap(key => ['--env', `${key}=${tools.env[key]}`]);
    supplied.push('--env', `npm_execpath=${npmCli}`);
    return tools.run(phase, workflow, ['test-run', '--secs', String(seconds), ...supplied, '--', ...args], (seconds + 600) * 1000);
  }

  const certificate = tools.run('certificate', '/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning'], 30_000);
  const signingName = `Developer ID Application: ${mac.identity}`;
  assert.ok(certificate.stdout.includes(`"${signingName}"`), 'The approved Developer ID identity is not available.');
  const signingProbe = path.join(control, 'signing-permission-probe');
  fs.copyFileSync('/usr/bin/true', signingProbe, fs.constants.COPYFILE_EXCL);
  await tools.retry('signing-permission', '/usr/bin/codesign', ['--force', '--sign', signingName, '--timestamp', signingProbe], 180_000);
  tools.run('signing-permission-verify', '/usr/bin/codesign', ['--verify', '--strict', signingProbe], 30_000);
  isolated('electron-install', [process.execPath, path.join(root, 'desktop/node_modules/electron/install.js')], 600);
  const installed = fs.readFileSync(path.join(root, 'desktop/node_modules/electron/dist/version'), 'utf8').trim();
  assert.equal(installed, common.electronVersion);
  console.log(`ELECTRON_INSTALLED version=${installed}`);
  isolated('build-both-renderers', [process.execPath, npmCli, '--prefix', path.join(root, 'desktop'), 'run', 'build'], 600);
  const stage = path.join(destination, 'stage');
  isolated('production-stage', [process.execPath, path.join(__dirname, 'stage-package.cjs'), stage, 'darwin', 'arm64'], 2700);

  let buildResult, artifacts;
  for (let attempt = 1; attempt <= 3; attempt++) {
    artifacts = path.join(destination, `artifacts-${attempt}`);
    const evidence = path.join(destination, `mac-build-${attempt}`);
    try {
      tools.run(`build-mac-${attempt}`, process.execPath, [path.join(__dirname, 'build-mac.cjs'), stage, artifacts, evidence, cache, candidate], 2 * 60 * 60_000);
      buildResult = JSON.parse(fs.readFileSync(path.join(evidence, 'result.json'), 'utf8'));
      break;
    } catch (error) {
      if (error.homeGuard || error.stdout?.includes('MAC_APP_SIGNED=true') || attempt === 3 || !tools.isTransient(error)) throw error;
      console.log(`MAC_SIGN_RETRY ${attempt + 1}/3 in 60 seconds; keep this attempt and use a fresh output directory.`);
      await new Promise(resolve => setTimeout(resolve, 60_000));
    }
  }
  const verified = await verifyMacPackage({ artifacts, stage, evidence: path.join(destination, 'verification'), tools, candidate });
  isolated('official-runtime', [process.execPath, path.join(__dirname, 'verify-mac-runtime.cjs'), verified.executable,
    path.join(destination, 'runtime'), destination, candidate], 600);
  assert.equal(packageCandidate(tools.env), candidate);
  assert.ok(fs.realpathSync(verified.temporary).startsWith(`${destination}${path.sep}`));
  const removed = fs.readdirSync(verified.temporary);
  fs.rmSync(verified.temporary, { recursive: true });
  const result = { candidate, version: common.extraMetadata.version, app: buildResult.app, artifacts, build: buildResult,
    verified: { ...verified, temporaryRemoved: removed }, runtime: path.join(destination, 'runtime/result.json'),
    durationMs: Date.now() - started, published: false };
  fs.writeFileSync(path.join(destination, 'result.json'), `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  console.log(`MAC_PACKAGE_READY candidate=${candidate} artifacts=${artifacts} duration_ms=${result.durationMs} published=false`);
  return result;
}

module.exports = packageMac;

if (require.main === module) {
  if (process.argv.length !== 4) {
    console.error('Usage: npm run package:mac -- <fresh-absolute-output> <existing-private-cache-parent>');
    process.exitCode = 1;
  } else {
    packageMac(...process.argv.slice(2)).catch(error => { console.error(error.stack); process.exitCode = 1; });
  }
}
