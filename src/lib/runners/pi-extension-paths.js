const path = require('node:path');

const piExtensionPaths = Object.freeze({
  approval: path.resolve(__dirname, '../../../kit/pi/approval.js'),
  autoCompact: path.resolve(__dirname, '../../../kit/pi/autoCompact.js'),
  background: path.resolve(__dirname, '../../../kit/pi/background.js'),
  bashDescription: path.resolve(__dirname, '../../../kit/pi/bashDescription.js'),
  externalMemory: path.resolve(__dirname, '../../../kit/pi/externalMemory.js'),
  mcp: require.resolve('pi-mcp-adapter'),
  pgrepFlGuard: path.resolve(__dirname, '../../../kit/pi/pgrepFlGuard.js'),
  quota: path.resolve(__dirname, '../../../kit/pi/quota.js'),
  remoteCompaction: path.resolve(__dirname, '../../../kit/pi/remoteCompaction.ts'),
  selfCompaction: path.resolve(__dirname, '../../../kit/pi/selfCompaction.ts'),
  wake: path.resolve(__dirname, '../../../kit/pi/wake.ts'),
  washStop: path.resolve(__dirname, '../../../kit/pi/washStop.ts'),
  web: path.resolve(__dirname, '../../../kit/pi/web.js'),
  workspaceHooks: path.resolve(__dirname, '../../../kit/pi/workspaceHooks.js'),
});

module.exports = piExtensionPaths;
