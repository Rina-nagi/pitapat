const fs = require('node:fs');
const path = require('node:path');

function packageDirectory(destination, root) {
  if (typeof destination !== 'string' || !path.isAbsolute(destination)) throw new Error('Pass an absolute package directory.');
  const parent = fs.realpathSync(path.dirname(destination));
  const relative = path.relative(fs.realpathSync(root), parent);
  if (relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))) {
    throw new Error('Package directories must be outside the repository, including symbolic link targets.');
  }
  if (fs.lstatSync(destination, { throwIfNoEntry: false })) throw new Error('Package directory must not exist.');
}

module.exports = packageDirectory;
