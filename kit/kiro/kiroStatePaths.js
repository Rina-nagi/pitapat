'use strict';

const path = require('node:path');

function kiroStatePaths({ snapshotPath, journalPath, stateDir, workDir }) {
  const directory = path.resolve(workDir, '.mousecrew', 'hooks');
  if (path.resolve(stateDir) !== directory || path.dirname(path.resolve(snapshotPath)) !== directory
      || path.dirname(path.resolve(journalPath)) !== directory) {
    throw new Error('workspace hooks: Kiro state must stay beside the workspace snapshot');
  }
  const name = path.basename(snapshotPath);
  return {
    counter: path.join(stateDir, `${name}.kiro-stop`),
    context: path.join(stateDir, `${name}.kiro-prompt`),
    cancellation: path.join(stateDir, `${name}.kiro-cancel`),
    epoch: path.join(stateDir, `${name}.kiro-epoch`),
  };
}

module.exports = kiroStatePaths;
