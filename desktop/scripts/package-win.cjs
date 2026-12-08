const environmentTokens = ['GH_TOKEN', 'GITHUB_TOKEN'].filter(key => process.env[key] !== undefined);
for (const key of ['GH_TOKEN', 'GITHUB_TOKEN']) delete process.env[key];

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { build, Platform, Arch } = require('electron-builder');
const identity = require('../main/AppIdentity');
const common = require('../build/builder.cjs');
const win = require('../build/win.cjs');
const { version } = require('../../package.json');
const packageDirectory = require('./package-directory.cjs');
const packageCandidate = require('./package-candidate.cjs');
const stagePackage = require('./stage-package.cjs');
const verifyWindowsUpdate = require('./verify-win-update.cjs');

function inventory(directory) {
  let files = 0, bytes = 0, longest = '';
  (function visit(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) { files++; bytes += fs.statSync(file).size; }
      const relative = path.relative(directory, file);
      if (relative.length > longest.length) longest = relative;
    }
  })(directory);
  return { files, bytes, longestPath: longest.split(path.sep).join('/'), longestLength: longest.length };
}

async function packageWin(output, privateCache) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Build the Windows package on Windows x64.');
  const root = path.resolve(__dirname, '../..');
  const candidate = packageCandidate(process.env);
  packageDirectory(output, root);
  if (typeof privateCache !== 'string' || !path.isAbsolute(privateCache)) throw new Error('Pass an existing absolute private cache directory, not a relative path.');
  const cache = fs.realpathSync(privateCache);
  if (fs.realpathSync(path.dirname(output)) !== cache) throw new Error('The fresh output directory must be a direct child of the explicit private cache directory.');
  const npmCli = process.env.npm_execpath;
  if (!npmCli || !path.isAbsolute(npmCli) || !fs.statSync(npmCli).isFile()) throw new Error('Run through npm run package:win.');
  assert.ok(fs.existsSync(path.join(root, 'desktop/build/installer.nsh')), 'The NSIS uninstall hook is missing.');
  fs.mkdirSync(output, { mode: 0o700 });
  const stage = path.join(output, 'stage');
  const artifacts = path.join(output, 'artifacts');
  const evidence = path.join(output, 'evidence');
  fs.mkdirSync(artifacts, { mode: 0o700 });
  fs.mkdirSync(evidence, { mode: 0o700 });

  const started = Date.now();
  execFileSync(process.execPath, [npmCli, '--prefix', path.join(root, 'desktop'), 'run', 'build'], { stdio: 'inherit' });
  assert.ok(fs.existsSync(path.join(root, 'desktop/renderer/dist/index.html')), 'The desktop renderer build is missing.');
  assert.ok(fs.existsSync(path.join(root, 'desktop/renderer/dist-mobile/index.html')), 'The mobile renderer build is missing.');
  const builtRenderersAt = Date.now();
  stagePackage({ destination: stage, platform: 'win32', arch: 'x64', npmCli });
  const staged = inventory(stage);
  const stagedAt = Date.now();
  console.log(`WIN_PACKAGE_STAGE files=${staged.files} bytes=${staged.bytes} longest=${staged.longestPath} longest_length=${staged.longestLength}`);

  await build({
    projectDir: path.resolve(__dirname, '..'),
    targets: Platform.WINDOWS.createTarget(['nsis'], Arch.x64),
    publish: 'never',
    config: {
      ...common,
      ...win,
      directories: { app: stage, output: artifacts, buildResources: path.resolve(__dirname, '../build') },
      electronDist: path.resolve(__dirname, '../node_modules/electron/dist'),
    },
  });
  const builtAt = Date.now();
  assert.equal(process.env.GH_TOKEN, undefined);
  assert.equal(process.env.GITHUB_TOKEN, undefined);

  const update = await verifyWindowsUpdate({ artifacts, evidence });
  const updateText = fs.readFileSync(path.join(artifacts, 'latest.yml'), 'utf8');

  const result = {
    candidate, version, platform: 'win32', arch: 'x64', exe: update.exeName, exeBytes: update.exeBytes, sha512: update.sha512,
    artifacts: fs.readdirSync(artifacts).sort(),
    stage: staged, signing: 'none', published: false, environmentTokensPresent: environmentTokens,
    durations: { renderersMs: builtRenderersAt - started, stageMs: stagedAt - builtRenderersAt, buildMs: builtAt - stagedAt, totalMs: Date.now() - started },
  };
  fs.writeFileSync(path.join(evidence, 'result.json'), `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  fs.writeFileSync(path.join(evidence, 'latest.yml'), updateText, { flag: 'wx', mode: 0o600 });
  console.log(`WIN_PACKAGE_READY candidate=${candidate} exe=${update.exeName} exe_bytes=${update.exeBytes} stage_files=${staged.files} build_ms=${result.durations.buildMs} total_ms=${result.durations.totalMs} published=false`);
  return result;
}

module.exports = packageWin;

if (require.main === module) {
  if (process.argv.length !== 4) {
    console.error('Usage: npm run package:win -- <fresh-absolute-output> <existing-private-cache-parent>');
    process.exitCode = 1;
  } else {
    packageWin(...process.argv.slice(2)).catch(error => { console.error(error.stack); process.exitCode = 1; });
  }
}