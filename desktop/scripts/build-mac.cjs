const fs = require('node:fs');
const path = require('node:path');
const { build, Platform, Arch } = require('electron-builder');
const { createBlockmap } = require('app-builder-lib/out/targets/differentialUpdateInfoBuilder');
const identity = require('../main/AppIdentity');
const common = require('../build/builder.cjs');
const mac = require('../build/mac.cjs');
const macTools = require('./mac-tools.cjs');
const notarizeMac = require('./notarize-mac.cjs');
const packageDirectory = require('./package-directory.cjs');
const { recordSignedApp, reuseSignedApp } = require('./signed-mac-app.cjs');

async function notarizeApp({ app, tools, evidence, reused }) {
  if (reused) {
    try {
      tools.run('reuse-app-staple-validate', '/usr/bin/xcrun', ['stapler', 'validate', app], 120_000);
      return { reusedTicket: true };
    } catch (error) {
      if (error.homeGuard) throw error;
      console.log('MAC_APP_NEEDS_NOTARIZATION');
    }
  }
  const zip = path.join(evidence, 'app-notary.zip');
  tools.run('app-notary-zip', '/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, zip], 10 * 60_000);
  const receipt = await notarizeMac({ file: zip, tools, evidence, phase: 'app' });
  await tools.retry('app-staple', '/usr/bin/xcrun', ['stapler', 'staple', app], 180_000);
  tools.run('app-staple-validate', '/usr/bin/xcrun', ['stapler', 'validate', app], 120_000);
  return receipt;
}

async function buildMac({ stage, output, evidence, cache, candidate }) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('Build on an Apple Silicon Mac.');
  const root = path.resolve(__dirname, '../..');
  packageDirectory(output, root);
  packageDirectory(evidence, root);
  if (![stage, output, evidence].every(directory => typeof directory === 'string' && path.isAbsolute(directory)
    && path.dirname(directory) === path.dirname(output)) || cache !== path.dirname(path.dirname(output))) {
    throw new Error('Mac build paths must be absolute siblings; their parent must be inside the explicit private cache directory.');
  }
  for (const directory of [stage, cache]) {
    if (fs.lstatSync(directory, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Mac build paths cannot be symbolic links.');
  }
  fs.mkdirSync(evidence, { mode: 0o700 });
  const tools = macTools({ evidence, cache, candidate, identity });
  const receipts = {};
  let signedApp = reuseSignedApp({ cache, destination: path.dirname(output), output, evidence, candidate,
    version: common.extraMetadata.version, tools });
  const started = Date.now();
  if (signedApp) receipts.app = await notarizeApp({ app: signedApp, tools, evidence, reused: true });
  const files = await build({
    prepackaged: signedApp || undefined,
    projectDir: path.resolve(__dirname, '..'),
    targets: Platform.MAC.createTarget(['dmg', 'zip'], Arch.arm64),
    publish: 'never',
    config: {
      ...common,
      directories: { app: stage, output, buildResources: path.resolve(__dirname, '../build') },
      electronDist: path.resolve(__dirname, '../node_modules/electron/dist'),
      forceCodeSigning: true,
      mac,
      // Stapling changes DMG bytes: compute its blockmap only after signing and stapling.
      dmg: { sign: false, writeUpdateInfo: false },
      async afterSign(context) {
        const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
        signedApp = app;
        recordSignedApp({ evidence, candidate, version: common.extraMetadata.version, app });
        receipts.app = await notarizeApp({ app, tools, evidence, reused: false });
      },
      async artifactBuildCompleted(event) {
        if (!event.file.endsWith('.dmg')) return;
        await tools.retry('dmg-sign', '/usr/bin/codesign',
          ['--sign', `Developer ID Application: ${mac.identity}`, '--timestamp', event.file], 180_000);
        receipts.dmg = await notarizeMac({ file: event.file, tools, evidence, phase: 'dmg' });
        await tools.retry('dmg-staple', '/usr/bin/xcrun', ['stapler', 'staple', event.file], 180_000);
        tools.run('dmg-staple-validate', '/usr/bin/xcrun', ['stapler', 'validate', event.file], 120_000);
        event.updateInfo = await createBlockmap(event.file, event.target, event.packager, event.safeArtifactName);
        event.isWriteUpdateInfo = true;
      },
    },
  });
  const result = { candidate, app: signedApp, files, receipts, durationMs: Date.now() - started };
  fs.writeFileSync(path.join(evidence, 'result.json'), `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  console.log(`MAC_BUILD_COMPLETE duration_ms=${result.durationMs}`);
  return result;
}

module.exports = buildMac;

if (require.main === module) {
  const [stage, output, evidence, cache, candidate] = process.argv.slice(2);
  buildMac({ stage, output, evidence, cache, candidate }).catch(error => {
    console.error(error.stack);
    process.exit(1);
  });
}
