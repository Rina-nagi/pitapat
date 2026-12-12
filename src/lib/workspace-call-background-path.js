'use strict';

const path = require('node:path');

module.exports = function workspaceCallBackgroundPath(workDir) {
  return path.join(path.resolve(workDir), '.mousecrew', 'call-background.png');
};
