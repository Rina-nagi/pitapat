const path = require('node:path');

const startupPaths = Object.freeze({
  LAUNCHD_LABEL: 'com.mousecrew.server',
  SCHEDULED_TASK: 'mousecrew-server',
  home(home) {
    return path.join(home, '.config', 'mousecrew');
  },
  macPlist(home, label = startupPaths.LAUNCHD_LABEL) {
    return path.join(home, 'Library', 'LaunchAgents', `${label}.plist`);
  },
  windowsDirectory(home, env) {
    return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'mousecrew-server');
  },
  windowsDefinition(home, env) {
    return path.join(startupPaths.windowsDirectory(home, env), 'task.xml');
  },
  loginItemFile(home) {
    return path.join(startupPaths.home(home), 'desktop-login-item.json');
  },
});

module.exports = startupPaths;
