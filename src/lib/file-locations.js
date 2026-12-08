const fs = require('node:fs');
const { PathBoundaryError } = require('./path-boundary');

function fileLocation(locationId, { projectsDir, homeDir, getWorkspaces }) {
  if (locationId === 'projects') return { id: locationId, root: projectsDir };
  if (locationId === 'home') return { id: locationId, root: homeDir };
  if (locationId === 'disk' && process.platform !== 'win32') return { id: locationId, root: '/' };
  if (process.platform === 'win32' && /^disk:[A-Za-z]$/.test(locationId)) {
    const root = `${locationId.at(-1).toUpperCase()}:\\`;
    try {
      if (fs.statSync(root).isDirectory()) return { id: locationId, root };
    } catch {}
  }
  const workspace = getWorkspaces().find(item => `workspace:${item.id}` === locationId);
  if (!workspace) throw new PathBoundaryError(`location "${locationId || ''}" does not exist`, 'location_not_found', 404);
  return { id: locationId, root: workspace.workDir };
}

module.exports = fileLocation;
