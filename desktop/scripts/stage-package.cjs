const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const identity = require('../main/AppIdentity');
const { version } = require('../../package.json');
const packageDirectory = require('./package-directory.cjs');
const pruneRuntimeOnlyFiles = require('./prune-runtime-only-files.cjs');
const pruneNativePrebuilds = require('./prune-native-prebuilds.cjs');
const scanNativeBinaries = require('./scan-native-binaries.cjs');

const root = path.resolve(__dirname, '..', '..');
const NOTCH_HELPER = 'desktop/notch/dist/MousecrewNotch';

function stagePackage({ destination, platform, arch, npmCli }) {
  packageDirectory(destination, root);
  if (!['darwin', 'win32'].includes(platform) || platform !== process.platform || arch !== process.arch) {
    throw new Error('Stage on the target Mac or Windows machine with its native architecture.');
  }
  if (!npmCli || !path.isAbsolute(npmCli) || !fs.statSync(npmCli).isFile()) throw new Error('Run staging through npm.');
  fs.mkdirSync(destination, { mode: 0o700 });
  for (const entry of ['package.json', 'package-lock.json', 'LICENSE', 'NOTICE', 'src', 'kit', 'bin',
    'desktop/package.json', 'desktop/package-lock.json', 'desktop/main', 'desktop/preload',
    'desktop/renderer/dist', 'desktop/renderer/dist-mobile']) {
    fs.cpSync(path.join(root, entry), path.join(destination, entry), { recursive: true });
  }
  if (platform === 'darwin') {
    if (!fs.existsSync(path.join(root, NOTCH_HELPER))) throw new Error(`Missing ${NOTCH_HELPER}: run npm --prefix desktop run build on a Mac with the Xcode command line tools.`);
    fs.cpSync(path.join(root, NOTCH_HELPER), path.join(destination, NOTCH_HELPER));
  }
  for (const cwd of [destination, path.join(destination, 'desktop')]) {
    execFileSync(process.execPath, [npmCli, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund',
      '--registry=https://registry.npmjs.org'], { cwd, stdio: 'inherit' });
  }
  const pruned = pruneRuntimeOnlyFiles(destination);
  console.log(`PRUNED sourcemaps=${pruned.sourcemaps} types=${pruned.types} docs=${pruned.docs}`);
  const manifest = JSON.parse(fs.readFileSync(path.join(destination, 'package.json'), 'utf8'));
  Object.assign(manifest, { name: identity.internalName, productName: identity.displayName,
    version, main: 'desktop/main/index.js' });
  delete manifest.scripts;
  fs.writeFileSync(path.join(destination, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  const runtimeDesktop = JSON.parse(fs.readFileSync(path.join(destination, 'desktop/package.json'), 'utf8'));
  for (const field of ['scripts', 'devDependencies']) delete runtimeDesktop[field];
  fs.writeFileSync(path.join(destination, 'desktop/package.json'), `${JSON.stringify(runtimeDesktop, null, 2)}\n`);
  pruneNativePrebuilds(destination, platform, arch);
  scanNativeBinaries(destination, platform, arch);
  console.log(`Staged ${destination}`);
  return destination;
}

module.exports = stagePackage;

if (require.main === module) {
  const [destination, platform, arch] = process.argv.slice(2);
  stagePackage({ destination, platform, arch, npmCli: process.env.npm_execpath });
}
