'use strict';

const { migrateWorkspaceAvatars } = require('./workspace-avatar-migration');
const { migrateWorkspaceCompanion } = require('./workspace-companion-migration');
const { migrateWorkspaceIdentity } = require('./workspace-identity-migration');

function runStartupMigrations({ agentsFile, now = () => new Date() } = {}) {
  const logs = [
    ...migrateWorkspaceIdentity({ agentsFile, now }),
    ...migrateWorkspaceAvatars({ agentsFile, now }),
    ...migrateWorkspaceCompanion({ agentsFile, now }),
  ];
  return logs.map(log => ({ at: now().toISOString(), ...log }));
}

module.exports = { runStartupMigrations };
