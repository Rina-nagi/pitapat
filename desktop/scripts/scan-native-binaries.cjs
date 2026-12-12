const fs = require('node:fs');
const path = require('node:path');
const nativeBinary = require('./native-binary.cjs');

function scanNativeBinaries(destination, platform, arch) {
  const mismatches = [];
  let binaries = 0;
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) {
        const found = nativeBinary(file);
        if (!found) continue;
        binaries++;
        if (found.platform !== platform || !found.arches.includes(arch)) {
          mismatches.push(`${path.relative(destination, file)}: ${found.platform}-${found.arches.join('+')}`);
        }
      }
    }
  }
  for (const directory of ['node_modules', 'desktop/node_modules', 'desktop/notch/dist']) {
    if (fs.existsSync(path.join(destination, directory))) visit(path.join(destination, directory));
  }
  if (mismatches.length) throw new Error(`Foreign native binaries for ${platform}-${arch}:\n${mismatches.join('\n')}`);
  console.log(`NATIVE_BINARY_SCAN target=${platform}-${arch} binaries=${binaries} mismatches=0`);
  return binaries;
}

module.exports = scanNativeBinaries;
