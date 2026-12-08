'use strict';

const path = require('node:path');

function archivePath(directory, workspaceId) {
  if (typeof workspaceId !== 'string' || !workspaceId || workspaceId === '.' || workspaceId === '..'
      || path.basename(workspaceId) !== workspaceId) {
    throw new Error('workspace id is not safe for an archive file');
  }
  return path.join(path.resolve(directory), `${workspaceId}.jsonl`);
}

module.exports = archivePath;
