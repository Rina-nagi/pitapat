'use strict';

const prepareFactorySeats = require('./factory-seats');
const { runStartupMigrations } = require('./startup-migrations');
const { fillMissingWorkspaceAvatars } = require('./workspace-avatar-pick');
const { consoleMirror } = require('./logbook');

function prepareStartupSeats({ workspaceRoot, agentsFile }) {
  const warnings = [];
  prepareFactorySeats(workspaceRoot, agentsFile, {
    warn: (text) => {
      warnings.push({ text, at: new Date().toISOString() });
      consoleMirror('warn', `[seats] ${text}`);
    },
  });
  warnings.push(...runStartupMigrations({ agentsFile }));
  return warnings;
}

function fillStartupAvatars(validatedWorkspaces) {
  return fillMissingWorkspaceAvatars({ workspaces: validatedWorkspaces }).map(log => ({ at: new Date().toISOString(), ...log }));
}

module.exports = { prepareStartupSeats, fillStartupAvatars };
