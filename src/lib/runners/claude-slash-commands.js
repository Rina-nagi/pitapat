'use strict';

module.exports = function slashCommands(event) {
  const terminal = new Set(Array.isArray(event.terminal_slash_commands)
    ? event.terminal_slash_commands.filter(name => typeof name === 'string')
    : []);
  const skills = new Set(Array.isArray(event.skills)
    ? event.skills.filter(name => typeof name === 'string')
    : []);
  const blocked = new Set(['clear', 'compact', 'model']);
  const local = new Set(['usage', 'cost', 'context']);
  const seen = new Set();
  return (Array.isArray(event.slash_commands) ? event.slash_commands : [])
    .filter(name => typeof name === 'string' && name && !seen.has(name)
      && !terminal.has(name) && !blocked.has(name) && seen.add(name))
    .map(name => ({
      name,
      execution: local.has(name) ? 'local' : skills.has(name) ? 'model' : 'unknown',
    }));
};
