'use strict';

const { formatArgs } = require('../../kit/launch-options.mjs');

function acpTerminalCommand(command, description, platform = process.platform) {
  const args = [command, ...description.loginArgs];
  if (platform !== 'win32') return formatArgs(args);
  const quote = value => `'${value.replaceAll("'", "''")}'`;
  const environment = Object.entries(description.env).map(([name, value]) => `$env:${name} = ${quote(value)}; `).join('');
  return `${environment}& ${args.map(quote).join(' ')}`;
}

module.exports = acpTerminalCommand;
