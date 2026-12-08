'use strict';

function terminalCommandHint(workspace, recipient, command) {
  const transport = workspace?.get?.(recipient)?.transport;
  return transport === 'terminal' || transport === 'remote'
    ? ` (terminal: ${command})`
    : '';
}

module.exports = { terminalCommandHint };
