const fs = require('node:fs');
const startFailure = require('./startFailure');

const LINE_LIMIT = 2_000;

function localLog(file) {
  let source;
  try {
    if (!fs.statSync(file).isFile()) return { unavailable: 'read_failed' };
    source = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { unavailable: error.code === 'ENOENT' ? 'no_runtime_record' : 'read_failed' };
  }
  const lines = source.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return {
    lines: lines.slice(-startFailure.LOG_LINES)
      .map(line => line.replace(/\r$/, '').slice(0, LINE_LIMIT)),
  };
}

module.exports = localLog;
