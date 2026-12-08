const os = require('node:os');
const path = require('node:path');
const ProjectDiscoveryConsent = require('./project-discovery-consent');
const createProjectCandidates = require('./project-candidates');
const createProjectFolderScan = require('./project-folder-scan');

module.exports = function createProjectDiscovery({ config, manager, projects, logbook, deps = {} }) {
  const discoveryConsent = deps.discoveryConsent || new ProjectDiscoveryConsent({
    file: config.projectDiscoveryFile,
    log: ({ code }) => logbook.append({
      level: 'warn', kind: 'projects', text: `project discovery consent ${code}`,
    }),
  });
  const projectCandidates = deps.projectCandidates || createProjectCandidates({
    getWorkspaces: () => config.workspaces || [],
    getAgents: () => manager.list(),
    projects,
    homeDir: os.homedir(),
    workspaceRoot: config.workspaceRoot,
    projectsDir: config.projectsDir,
    dataDir: path.dirname(config.dbPath),
    env: process.env,
  });
  const folderScan = deps.folderScan || createProjectFolderScan({
    projects,
    homeDir: os.homedir(),
    workspaceRoot: config.workspaceRoot,
    projectsDir: config.projectsDir,
    dataDir: path.dirname(config.dbPath),
  });
  return { discoveryConsent, projectCandidates: { ...projectCandidates, scan: folderScan.scan } };
};
