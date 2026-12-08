const fs = require('node:fs');
const path = require('node:path');

const protectedName = /^(licen[cs]e|notice|copying|authors|patents)/i;

function pruneRuntimeOnlyFiles(destination) {
  const pruned = { sourcemaps: 0, types: 0, docs: 0 };
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) { visit(file); continue; }
      if (!entry.isFile() || protectedName.test(entry.name)) continue;
      const name = entry.name.toLowerCase();
      if (name.endsWith('.map')) pruned.sourcemaps++;
      else if (/\.d\.(ts|mts|cts)$/.test(name)) pruned.types++;
      else if (name.endsWith('.md')) pruned.docs++;
      else continue;
      fs.rmSync(file);
    }
  }
  for (const root of [path.join(destination, 'node_modules'), path.join(destination, 'desktop/node_modules')]) {
    if (fs.existsSync(root)) visit(root);
  }
  return pruned;
}

module.exports = pruneRuntimeOnlyFiles;
