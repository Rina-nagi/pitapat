const fs = require('node:fs');

module.exports = function readHandleFromStart(handle) {
  const { size } = fs.fstatSync(handle);
  const bytes = Buffer.alloc(size);
  let filled = 0;
  while (filled < size) {
    const read = fs.readSync(handle, bytes, filled, size - filled, filled);
    if (read === 0) break;
    filled += read;
  }
  return bytes.subarray(0, filled);
};
