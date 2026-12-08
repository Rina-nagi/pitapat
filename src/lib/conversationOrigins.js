'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createWorkspaceArchive } = require('./workspace-archive');

function conversationOrigins({ dataDir, windows, workspaces, bindings }) {
  const origins = [];
  const archived = createWorkspaceArchive({ dataDir }).list();
  for (const { record } of archived) {
    if (!record) throw Object.assign(new Error('workspace archive unreadable'), { code: 'archive_unreadable' });
    origins.push(...record.windows);
  }
  const directories = new Set([...workspaces, ...archived.map(item => item.record.workspace), ...windows]
    .map(item => item.workDir).filter(Boolean));
  for (const workDir of directories) {
    const directory = path.join(workDir, '.mousecrew', 'archive');
    try { fs.lstatSync(directory); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(directory, entry.name, 'window.json');
      let record;
      try { record = JSON.parse(fs.readFileSync(file, 'utf8')); }
      catch (error) {
        if (error.code === 'ENOENT') {
          try { fs.lstatSync(file); } catch (missing) { if (missing.code === 'ENOENT') continue; }
        }
        throw Object.assign(new Error('window archive unreadable'), { code: 'archive_unreadable' });
      }
      if (!record?.window || typeof record.window.id !== 'string') {
        throw Object.assign(new Error('window archive invalid'), { code: 'archive_unreadable' });
      }
      origins.push(record.window);
    }
  }
  for (const { binding } of bindings) {
    if (!binding) continue;
    for (const entry of binding.entries) origins.push({ id: entry.id, displayName: entry.name,
      bridged: true, bridgedDevice: binding.device, workspaceIdentity: { id: entry.mouse } });
  }
  return [...origins, ...windows];
}

module.exports = conversationOrigins;
