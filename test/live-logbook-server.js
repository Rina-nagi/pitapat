// live-logbook-server.js — child process for the logbook live check. Starts the real
// server against the prepared root, optionally crashes it in one of the two fatal
// shapes. Not part of `npm test` (the suite only runs test/*.test.js).
const path = require('node:path');
const { start } = require('../src/server');

const root = process.argv[2];
const mode = process.argv[3] || '';

const ctx = start({
  root: path.join(root, 'data'),
  configFile: path.join(root, 'data', 'config.json'),
  agentsFile: path.join(root, 'data', 'agents.json'),
  workspaceRoot: path.join(root, 'home', 'mousecrew'),
});

ctx.server.on('listening', () => {
  console.log(`LIVE-READY ${ctx.server.address().port}`);
  if (mode === '--throw') setTimeout(() => { throw new Error('live-uncaught-logbook'); }, 300);
  if (mode === '--reject') setTimeout(() => { Promise.reject(new Error('live-rejection-logbook')); }, 300);
});
