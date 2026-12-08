'use strict';

const path = require('node:path');

module.exports = function workspaceAvatarPath(workDir) {
  return path.join(path.resolve(workDir), '.mousecrew', 'avatar.png');
};
