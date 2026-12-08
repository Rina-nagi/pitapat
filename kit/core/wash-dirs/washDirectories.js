const path = require('node:path');

// The one place that computes a window's session-wash directories: its own handoff,
// compaction-block, and background-prewrite directories under <workDir>/.mousecrew/.
// session-wash.js, the Pi runner, and the approval allow rules all call this — the
// paths are computed nowhere else.
module.exports = function washDirectories(workDir, id) {
  const root = path.join(path.resolve(workDir), '.mousecrew');
  return {
    workDir: path.resolve(workDir),
    handoff: path.join(root, 'handoff', id),
    compact: path.join(root, 'compact', id),
    handoffPrewrite: path.join(root, 'handoff-prewrite', id),
  };
};
