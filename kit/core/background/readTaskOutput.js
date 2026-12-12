const fs = require('node:fs');

const MAX_RETURN_BYTES = 64 * 1024;

function readTaskOutput(logPath, offset, end) {
  const length = Math.max(0, end - offset);
  let output = '';
  let truncated = false;
  if (length > 0) {
    const fd = fs.openSync(logPath, 'r');
    try {
      if (length <= MAX_RETURN_BYTES) {
        const buffer = Buffer.alloc(length);
        fs.readSync(fd, buffer, 0, length, offset);
        output = buffer.toString('utf8');
      } else {
        const half = MAX_RETURN_BYTES / 2;
        const head = Buffer.alloc(half);
        const tail = Buffer.alloc(half);
        fs.readSync(fd, head, 0, half, offset);
        fs.readSync(fd, tail, 0, half, end - half);
        output = `${head.toString('utf8')}\n... output clipped; full log: ${logPath} ...\n${tail.toString('utf8')}`;
        truncated = true;
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  return { output, truncated };
}

module.exports = readTaskOutput;
