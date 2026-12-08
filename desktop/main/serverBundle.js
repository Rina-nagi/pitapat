const releaseVersion = require('./releaseVersion');

const name = 'pitapat-server';
const platform = 'linux';
const arch = 'x64';
const bundleFields = Object.freeze(['name', 'version', 'platform', 'arch', 'node', 'pi', 'commit']);
const releaseFields = Object.freeze([...bundleFields, 'sha256', 'size', 'unpackedSize']);

function forVersion(version) {
  if (!releaseVersion(version)) throw new Error('认不出 App 的版本号。');
  const stem = `${name}-${version}-${platform}-${arch}`;
  return { name, version, platform, arch, stem, archive: `${stem}.tar.xz`, manifest: `${stem}.json` };
}

const serverBundle = Object.freeze({ name, platform, arch, bundleFields, releaseFields, forVersion });
module.exports = serverBundle;
