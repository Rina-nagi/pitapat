const path = require('node:path');
const { fileURLToPath } = require('node:url');

module.exports = function summarizeTests(text, files) {
  let counts = null;
  const failures = new Map();
  const observed = new Set();
  const malformed = [];
  const partial = { passed: 0, failed: 0, skipped: 0, cancelled: 0 };
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { malformed.push(index + 1); continue; }
    const { type, data } = event;
    if (type === 'test:summary' && !data.file) counts = data.counts;
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const file = data.file?.startsWith('file:') ? fileURLToPath(data.file) : data.file;
    if (file) observed.add(path.resolve(file));
    if (data.skip !== undefined) partial.skipped += 1;
    else if (type === 'test:pass') partial.passed += 1;
    else if (/cancelledByParent|testTimeoutFailure/.test(data.details?.error || '')) partial.cancelled += 1;
    else partial.failed += 1;
    if (type === 'test:fail' && file && !failures.has(file)) {
      failures.set(file, { file, test: data.name, line: data.line, error: data.details?.error || 'No error details emitted' });
    }
  }
  return {
    complete: counts !== null && malformed.length === 0,
    counts, partialEventCounts: counts ? null : partial,
    failedFiles: [...failures.values()], failedFileCount: failures.size,
    unreportedFiles: files.filter(file => !observed.has(path.resolve(file))),
    malformedLines: malformed,
  };
};
