const fs = require('node:fs');
const path = require('node:path');

function keepDirectory(directory, target) {
  if (!fs.statSync(path.join(directory, target)).isDirectory()) throw new Error(`Native prebuild is missing: ${directory}/${target}`);
  for (const entry of fs.readdirSync(directory)) {
    if (entry !== target) fs.rmSync(path.join(directory, entry), { recursive: true });
  }
}

function pruneNativePrebuilds(destination, platform, arch) {
  const modules = path.join(destination, 'desktop/node_modules');
  const prebuilds = path.join(modules, 'node-pty/prebuilds');
  keepDirectory(prebuilds, `${platform}-${arch}`);
  if (platform === 'darwin') {
    const helper = path.join(prebuilds, `${platform}-${arch}`, 'spawn-helper');
    fs.chmodSync(helper, fs.statSync(helper).mode | 0o111);
  }
  const native = path.join(modules, '@earendil-works/pi-tui/native');
  keepDirectory(native, platform);
  keepDirectory(path.join(native, platform, 'prebuilds'), `${platform}-${arch}`);
  const conpty = path.join(modules, 'node-pty/third_party/conpty');
  if (platform !== 'win32') fs.rmSync(conpty, { recursive: true });
  else {
    for (const version of fs.readdirSync(conpty)) keepDirectory(path.join(conpty, version), `win10-${arch}`);
  }
}

module.exports = pruneNativePrebuilds;
