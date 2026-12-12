const path = require('node:path');

function backgroundPaths(workDir, windowId) {
  const directory = path.join(workDir, '.mousecrew', 'background', windowId);
  return { ledgerPath: path.join(directory, 'tasks.json'), logDirectory: path.join(directory, 'logs') };
}

module.exports = backgroundPaths;
