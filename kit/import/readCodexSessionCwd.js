const fs = require('node:fs');
const withDeadline = require('./withDeadline');

const CHUNK_BYTES = 16 * 1024;
const MAX_FIRST_LINE_BYTES = 256 * 1024;

function tooLong() {
  const error = new Error('Codex session metadata line is too long');
  error.code = 'first_line_too_long';
  return error;
}

module.exports = async function readCodexSessionCwd(file, {
  deadline = Infinity, now = Date.now,
} = {}) {
  let opening;
  let handle;
  try {
    handle = await withDeadline(() => {
      opening = fs.promises.open(file, 'r');
      return opening;
    }, { deadline, now });
  } catch (error) {
    if (error.code === 'source_timeout' && opening) {
      void opening.then(opened => opened.close()).catch(() => {});
    }
    throw error;
  }

  try {
    const chunks = [];
    let offset = 0;
    while (offset <= MAX_FIRST_LINE_BYTES) {
      const buffer = Buffer.alloc(Math.min(CHUNK_BYTES, MAX_FIRST_LINE_BYTES + 1 - offset));
      const read = await withDeadline(
        () => handle.read(buffer, 0, buffer.length, offset),
        { deadline, now },
      );
      if (!read.bytesRead) break;
      const chunk = buffer.subarray(0, read.bytesRead);
      const newline = chunk.indexOf(0x0a);
      if (newline !== -1) {
        if (offset + newline > MAX_FIRST_LINE_BYTES) throw tooLong();
        chunks.push(chunk.subarray(0, newline));
        offset += newline;
        break;
      }
      chunks.push(chunk);
      offset += read.bytesRead;
      if (offset > MAX_FIRST_LINE_BYTES) throw tooLong();
    }
    if (offset > MAX_FIRST_LINE_BYTES) throw tooLong();
    const row = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (row?.type !== 'session_meta' || typeof row.payload?.cwd !== 'string' || !row.payload.cwd) {
      return null;
    }
    return {
      cwd: row.payload.cwd,
      timestamp: typeof row.payload.timestamp === 'string' ? row.payload.timestamp : null,
    };
  } finally {
    const closing = Promise.resolve().then(() => handle.close());
    try {
      await withDeadline(() => closing, { deadline, now });
    } catch (error) {
      if (error.code === 'source_timeout') void closing.catch(() => {});
      throw error;
    }
  }
};
