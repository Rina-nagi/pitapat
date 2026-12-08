'use strict';

const crypto = require('node:crypto');
const path = require('node:path');

function atomicWrite(fileSystem, target, content, mode = 0o600) {
  const temp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${crypto.randomUUID()}.tmp`);
  try {
    fileSystem.writeFileSync(temp, content, { mode });
    fileSystem.renameSync(temp, target);
  } catch (error) {
    try { fileSystem.unlinkSync(temp); } catch {}
    throw error;
  }
}

module.exports = atomicWrite;
