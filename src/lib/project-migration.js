const path = require('node:path');
const ProjectDocuments = require('./project-documents');
const MachineIdentity = require('./machine-identity');
const { createProjectRegistry } = require('./project-registry');

function comparable(value) {
  return ProjectDocuments.cleanProjectName(String(value)).toLocaleLowerCase('en-US');
}

function mergeProjects({ registry, documents, configured = [], log = () => {}, adoptFolders = true }) {
  return registry.runAtomic(() => {
    registry.migrateLegacyRepos();
    const folders = documents.listProjects().map(project => project.name).sort((a, b) => a.localeCompare(b, 'en'));
    const claimed = new Set(registry.records(true).filter(project => project.folder)
      .map(project => project.folder.toLocaleLowerCase('en-US')));
    const availableFolder = project => folders.find(folder => {
      if (claimed.has(folder.toLocaleLowerCase('en-US'))) return false;
      const candidate = comparable(folder);
      return candidate === comparable(project.name) || candidate === comparable(project.id);
    });

    for (const project of configured.filter(project => !registry.wasMoved(project))) {
      const existing = registry.find(project.id);
      if (existing) {
        if (existing.name !== project.name || existing.prefix !== project.prefix) {
          log(`项目 ${project.id} 的配置和名册不同，以库为准`);
        }
        continue;
      }
      const folder = availableFolder(project);
      registry.create({ ...project, ...(folder ? { folder } : {}) });
      if (folder) claimed.add(folder.toLocaleLowerCase('en-US'));
    }

    if (adoptFolders) for (const folder of folders) {
      const folded = folder.toLocaleLowerCase('en-US');
      if (claimed.has(folded) || registry.wasMoved({ folder })) continue;
      const candidate = comparable(folder);
      const project = registry.records(true).find(row => (
        !row.folder && (comparable(row.name) === candidate || comparable(row.id) === candidate)
      ));
      if (project) registry.bindFolder(project.id, folder);
      else registry.create({ name: folder, folder });
      claimed.add(folded);
    }

    const occupied = new Set([
      ...documents.listProjects().map(project => project.name),
      ...registry.records(true).filter(project => project.folder).map(project => project.folder),
    ].map(folder => folder.toLocaleLowerCase('en-US')));
    for (const project of registry.records(true).filter(row => !row.folder)) {
      const base = ProjectDocuments.cleanProjectName(project.name);
      let folder = base;
      if (occupied.has(folder.toLocaleLowerCase('en-US'))) {
        folder = `${base}-${ProjectDocuments.cleanProjectName(project.id)}`;
        if (occupied.has(folder.toLocaleLowerCase('en-US'))) {
          throw new Error(`project folder "${folder}" is already occupied`);
        }
      }
      registry.bindFolder(project.id, folder);
      occupied.add(folder.toLocaleLowerCase('en-US'));
    }

    return registry.records(true);
  });
}

function prepareProjects({ store, dataDir, projectsDir, configured, publishChange, log, homeBridge, workspaceRoot }) {
  const documents = new ProjectDocuments({ projectsDir: path.resolve(projectsDir), publishChange });
  const registry = createProjectRegistry({
    store,
    documents,
    machineIdentity: new MachineIdentity({ directory: dataDir }),
  });
  // 她那版（有家、家不是另一台壳子）的项目名册只有服务器那一份：项目根下的文件夹不往本机名册补登，
  // 不然 App 里建出来的文件夹下次开 App 就多一行本机项目。通用版、成员机照旧补。
  const adoptFolders = !homeBridge || homeBridge.kind === 'mousecrew';
  try {
    mergeProjects({ registry, documents, configured, log, adoptFolders });
  } catch (error) {
    log(`项目老数据合并失败，名册保持合并前状态：${error.message}`);
  }
  if (!homeBridge && workspaceRoot && registry.records(true).length === 0) {
    try {
      registry.create({ name: '日常', prefix: 'DAILY' });
    } catch (error) {
      log(`默认项目没建成，后台照起：${error.message}`);
    }
  }
  return { documents, registry };
}

module.exports = { mergeProjects, prepareProjects };
