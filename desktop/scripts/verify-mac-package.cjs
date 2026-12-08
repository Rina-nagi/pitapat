const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { gunzipSync } = require('node:zlib');
const { load } = require('js-yaml');
const { buildBlockMap } = require('app-builder-lib/out/targets/blockmap/blockmap');
const identity = require('../main/AppIdentity');
const mac = require('../build/mac.cjs');
const { version } = require('../../package.json');
const packageContents = require('./package-contents.cjs');

async function verifyMacPackage({ artifacts, stage, evidence, tools, candidate }) {
  fs.mkdirSync(evidence, { mode: 0o700 });
  const trial = path.join(evidence, 'temporary');
  fs.mkdirSync(trial, { mode: 0o700 });
  const env = { ...tools.env, HOME: trial, CFFIXED_USER_HOME: trial, CLAUDE_CONFIG_DIR: path.join(trial, 'claude') };
  const gate = tools.begin('final-artifacts');
  function fakeTool(executable, args) {
    const result = spawnSync(executable, args, { env, encoding: 'utf8', timeout: 180_000, maxBuffer: 16 * 1024 * 1024 });
    console.log([executable, ...args].map(value => JSON.stringify(value)).join(' '));
    if (result.stdout) console.log(result.stdout.trim());
    if (result.stderr) console.log(result.stderr.trim());
    if (result.status !== 0 || result.error) throw new Error(`${executable}: ${result.error?.message || `status ${result.status}`}`);
    return result.stdout;
  }
  function verifyApp(app, phase) {
    tools.run(`${phase}-codesign`, '/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', app], 180_000);
    const detail = tools.run(`${phase}-signature`, '/usr/bin/codesign', ['-dvv', app], 120_000);
    assert.ok(`${detail.stdout}${detail.stderr}`.includes(`Authority=Developer ID Application: ${mac.identity}`), 'Unexpected App signing authority.');
    tools.run(`${phase}-ticket`, '/usr/bin/xcrun', ['stapler', 'validate', app], 120_000);
    const assessment = tools.run(`${phase}-gatekeeper`, '/usr/sbin/spctl', ['-a', '-vvv', '-t', 'exec', app], 180_000);
    assert.match(`${assessment.stdout}${assessment.stderr}`, /accepted/);
    assert.match(`${assessment.stdout}${assessment.stderr}`, /source=Notarized Developer ID/);
    const info = path.join(app, 'Contents/Info.plist');
    assert.equal(fakeTool('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', info]).trim(), identity.appId);
    assert.equal(fakeTool('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', info]).trim(), version);
  }
  try {
    const update = load(fs.readFileSync(path.join(artifacts, 'latest-mac.yml'), 'utf8'));
    assert.equal(update.version, version);
    assert.equal(update.files.length, 2);
    const checked = [];
    for (const extension of ['zip', 'dmg']) {
      const name = `${identity.displayName}-${version}-mac-arm64.${extension}`;
      const file = path.join(artifacts, name);
      const descriptor = update.files.find(item => item.url === name);
      assert.ok(descriptor, `${name} is missing from latest-mac.yml`);
      const expectedMap = path.join(evidence, `${name}.expected-blockmap`);
      const fresh = await buildBlockMap(file, 'gzip', expectedMap);
      assert.equal(descriptor.sha512, fresh.sha512, `${name} update checksum does not match final bytes`);
      assert.equal(descriptor.size, fresh.size, `${name} update size does not match final bytes`);
      const shippedMap = `${file}.blockmap`;
      if (extension === 'dmg' || fs.existsSync(shippedMap)) {
        assert.deepEqual(JSON.parse(gunzipSync(fs.readFileSync(shippedMap))), JSON.parse(gunzipSync(fs.readFileSync(expectedMap))), `${name} blockmap was computed before its final mutation`);
      }
      checked.push({ name, ...fresh, blockmap: fs.existsSync(shippedMap) });
    }
    const zip = path.join(artifacts, `${identity.displayName}-${version}-mac-arm64.zip`);
    const unpacked = path.join(trial, 'unpacked');
    fakeTool('/usr/bin/ditto', ['-x', '-k', zip, unpacked]);
    const app = path.join(unpacked, `${identity.displayName}.app`);
    const executableName = fakeTool('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleExecutable', path.join(app, 'Contents/Info.plist')]).trim();
    assert.equal(executableName, identity.displayName);
    const executable = path.join(app, 'Contents/MacOS', executableName);
    assert.ok(fs.existsSync(executable));
    verifyApp(app, 'zip-app');
    const runtime = path.join(app, 'Contents/Resources/app');
    const desktopPackages = packageContents({ resources: path.join(app, 'Contents/Resources'), runtime, stage, platform: 'darwin', arch: 'arm64' });
    let files = 0, symlinks = 0, bytes = 0;
    function inventory(directory) {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) inventory(file);
        else if (entry.isSymbolicLink()) symlinks++;
        else { files++; bytes += fs.statSync(file).size; }
      }
    }
    inventory(app);
    const dmg = path.join(artifacts, `${identity.displayName}-${version}-mac-arm64.dmg`);
    tools.run('dmg-codesign', '/usr/bin/codesign', ['--verify', '--strict', '--verbose=2', dmg], 180_000);
    tools.run('dmg-ticket', '/usr/bin/xcrun', ['stapler', 'validate', dmg], 120_000);
    const copy = path.join(trial, 'downloaded.dmg');
    fs.copyFileSync(dmg, copy, fs.constants.COPYFILE_EXCL);
    fakeTool('/usr/bin/xattr', ['-w', 'com.apple.quarantine', `0081;${Math.floor(Date.now() / 1000).toString(16)};Package-Verification;`, copy]);
    const quarantine = fakeTool('/usr/bin/xattr', ['-p', 'com.apple.quarantine', copy]).trim();
    assert.match(quarantine, /^0081;/);
    const mount = path.join(trial, 'mounted');
    fs.mkdirSync(mount);
    try {
      fakeTool('/usr/bin/hdiutil', ['attach', copy, '-nobrowse', '-noautoopen', '-readonly', '-mountpoint', mount, '-plist']);
      verifyApp(path.join(mount, `${identity.displayName}.app`), 'quarantine-app');
    } finally {
      fakeTool('/usr/bin/hdiutil', ['detach', mount]);
    }
    const result = { candidate, app, executable, temporary: trial, artifacts: checked, desktopPackages, installed: { files, symlinks, bytes }, quarantine, mountedVolumeDetached: true };
    fs.writeFileSync(path.join(evidence, 'result.json'), `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    console.log(`MAC_PACKAGE_VERIFIED files=${files} symlinks=${symlinks} bytes=${bytes}`);
    return result;
  } finally {
    tools.finish(gate);
  }
}

module.exports = verifyMacPackage;
