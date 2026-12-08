const fs = require('node:fs');
const path = require('node:path');
const identity = require('../main/AppIdentity');
const mac = require('../build/mac.cjs');

function recordSignedApp({ evidence, candidate, version, app }) {
  fs.writeFileSync(path.join(evidence, 'signed-app.json'), `${JSON.stringify({ candidate, version, app }, null, 2)}\n`,
    { flag: 'wx', mode: 0o600 });
  console.log('MAC_APP_SIGNED=true');
}

function signedAppAt(directory, evidence, candidate, version, tools) {
  const receipt = path.join(evidence, 'signed-app.json');
  if (!fs.existsSync(receipt)) return null;
  try {
    const record = JSON.parse(fs.readFileSync(receipt, 'utf8'));
    if (record.candidate !== candidate || record.version !== version) return null;
    const relative = path.relative(fs.realpathSync(directory), fs.realpathSync(record.app));
    if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) throw new Error('App is outside its recorded attempt');
    tools.run('reuse-app-codesign', '/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', record.app], 180_000);
    const detail = tools.run('reuse-app-authority', '/usr/bin/codesign', ['-dvv', record.app], 120_000);
    if (!`${detail.stdout}${detail.stderr}`.includes(`Authority=Developer ID Application: ${mac.identity}`)) throw new Error('Unexpected App signing authority');
    return record.app;
  } catch (error) {
    if (error.homeGuard) throw error;
    console.log(`MAC_APP_NOT_REUSABLE ${receipt}: ${error.message}`);
    return null;
  }
}

function reuseSignedApp({ cache, destination, output, evidence, candidate, version, tools }) {
  const attempts = fs.readdirSync(cache, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^mac-\d+$/.test(entry.name) && path.join(cache, entry.name) !== destination)
    .sort((left, right) => Number(right.name.slice(4)) - Number(left.name.slice(4)));
  for (const attempt of attempts) {
    const directory = path.join(cache, attempt.name);
    const builds = fs.readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^mac-build-\d+$/.test(entry.name))
      .sort((left, right) => Number(right.name.slice(10)) - Number(left.name.slice(10)));
    for (const build of builds) {
      const source = signedAppAt(directory, path.join(directory, build.name), candidate, version, tools);
      if (!source) continue;
      const app = path.join(output, 'mac-arm64', `${identity.displayName}.app`);
      fs.mkdirSync(path.dirname(app), { recursive: true, mode: 0o700 });
      tools.run('reuse-app-copy', '/usr/bin/ditto', [source, app], 10 * 60_000);
      recordSignedApp({ evidence, candidate, version, app });
      console.log(`MAC_APP_REUSED ${source}`);
      return app;
    }
  }
  return null;
}

module.exports = { recordSignedApp, reuseSignedApp };
