'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createWindowsCommand } = require('./windows-fake-command');

function createFixtureCommand(root, name, file) {
  const source = `require(${JSON.stringify(file)});\n`;
  if (process.platform === 'win32') return createWindowsCommand(root, name, source);
  const command = path.join(root, name);
  fs.writeFileSync(command, `#!/usr/bin/env node\n${source}`, { mode: 0o700 });
  return command;
}

module.exports = createFixtureCommand;
