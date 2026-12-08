const path = require('node:path');

module.exports = function windowAvatarPath(workDir, windowId) {
  return path.join(path.resolve(workDir), '.mousecrew', 'avatars', `${windowId}.png`);
};
