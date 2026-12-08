const crypto = require('node:crypto');
const path = require('node:path');
const ProjectDocuments = require('./project-documents');
const { gitMainRepo } = require('./git-main-repo');
const MoveTableArchive = require('./MoveTableArchive');

const PREFIX_PATTERN = /^[A-Z]{2,5}$/;

function projectError(statusCode, code, message, extra = {}) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  Object.assign(error, extra);
  return error;
}

function suffixLetters(value) {
  let number = value;
  let suffix = '';
  do {
    suffix = String.fromCharCode(65 + (number % 26)) + suffix;
    number = Math.floor(number / 26) - 1;
  } while (number >= 0);
  return suffix;
}

function prefixBase(name) {
  const initials = name.match(/[A-Za-z]+/g)?.map(part => part[0].toUpperCase()).join('') || '';
  return initials.length >= 2 ? initials.slice(0, 5) : 'PJ';
}

function createProjectRegistry({ store, documents, machineIdentity, idFactory = () => crypto.randomBytes(4).toString('hex') }) {
  const db = store.db;
  const columns = new Set(db.prepare('PRAGMA table_info(projects)').all().map(row => row.name));
  if (!columns.has('folder')) db.exec('ALTER TABLE projects ADD COLUMN folder TEXT');
  if (!columns.has('archived_at')) db.exec('ALTER TABLE projects ADD COLUMN archived_at TEXT');
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_folder
    ON projects(folder COLLATE NOCASE) WHERE folder IS NOT NULL`);
  db.exec(`CREATE TABLE IF NOT EXISTS project_repos (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    machine TEXT NOT NULL,
    path TEXT NOT NULL,
    PRIMARY KEY (project_id, machine, path),
    UNIQUE (machine, path)
  )`);

  const projectColumns = 'id,name,prefix,description,created_at,folder,archived_at';
  const q = {
    all: db.prepare(`SELECT ${projectColumns} FROM projects ORDER BY created_at ASC, id ASC`),
    active: db.prepare(`SELECT ${projectColumns} FROM projects WHERE archived_at IS NULL ORDER BY created_at ASC, id ASC`),
    get: db.prepare(`SELECT ${projectColumns} FROM projects WHERE id = ?`),
    byName: db.prepare('SELECT id FROM projects WHERE name = ? COLLATE NOCASE AND archived_at IS NULL AND id <> ?'),
    byPrefix: db.prepare('SELECT id FROM projects WHERE prefix = ? AND archived_at IS NULL AND id <> ?'),
    byFolder: db.prepare('SELECT id FROM projects WHERE folder = ? COLLATE NOCASE AND id <> ?'),
    insert: db.prepare(`INSERT INTO projects (id, name, prefix, folder, description)
      VALUES (?, ?, ?, ?, ?)`),
    update: db.prepare('UPDATE projects SET name = ?, prefix = ?, description = ? WHERE id = ?'),
    bindFolder: db.prepare('UPDATE projects SET folder = ? WHERE id = ?'),
    archive: db.prepare("UPDATE projects SET archived_at = datetime('now') WHERE id = ?"),
    restore: db.prepare('UPDATE projects SET archived_at = NULL WHERE id = ?'),
    repos: db.prepare('SELECT path FROM project_repos WHERE project_id = ? AND machine = ? ORDER BY path'),
    machineRepos: db.prepare('SELECT path FROM project_repos WHERE machine = ? ORDER BY path'),
    repoOwner: db.prepare('SELECT project_id FROM project_repos WHERE machine = ? AND path = ?'),
    addRepo: db.prepare('INSERT OR IGNORE INTO project_repos (project_id, machine, path) VALUES (?, ?, ?)'),
    removeRepo: db.prepare('DELETE FROM project_repos WHERE project_id = ? AND machine = ? AND path = ?'),
  };
  let atomicFolders = null;

  function requireProject(id) {
    const row = q.get.get(id);
    if (!row) throw projectError(404, 'project_not_found', `project "${id}" was not found`);
    return row;
  }

  function records(includeArchived) {
    return includeArchived ? q.all.all() : q.active.all();
  }

  function documentProjectAvailable(folder) {
    return !!q.byFolder.get(folder, '') || !new MoveTableArchive(store).hasProject({ folder });
  }

  function documentProjects() {
    const rows = documents.listProjects();
    const moved = new MoveTableArchive(store).movedProjects(rows.map(row => ({ folder: row.name })));
    const active = new Set(db.prepare('SELECT folder FROM projects WHERE folder COLLATE NOCASE IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(rows.map(row => row.name))).map(row => row.folder.toLocaleLowerCase('en-US')));
    return rows.filter((row, index) => !moved.has(index) || active.has(row.name.toLocaleLowerCase('en-US')));
  }

  function usedPrefixes(excludeId = '') {
    return new Set(q.active.all().filter(row => row.id !== excludeId && row.prefix).map(row => row.prefix));
  }

  function availablePrefix(name, excludeId = '') {
    const used = usedPrefixes(excludeId);
    const base = prefixBase(name);
    if (!used.has(base)) return base;
    for (let number = 0; ; number += 1) {
      const suffix = suffixLetters(number);
      if (suffix.length > 3) break;
      const candidate = base.slice(0, 5 - suffix.length) + suffix;
      if (!used.has(candidate)) return candidate;
    }
    throw projectError(409, 'prefix_unavailable', `no prefix up to 5 letters is available for "${name}"`);
  }

  function assertName(name, excludeId = '') {
    if (q.byName.get(name, excludeId)) {
      throw projectError(409, 'name_taken', `project name "${name}" is already in use`);
    }
  }

  function assertPrefix(prefix, name, excludeId = '') {
    if (typeof prefix !== 'string' || !PREFIX_PATTERN.test(prefix)) {
      throw projectError(400, 'invalid_prefix', 'prefix must contain 2-5 uppercase letters');
    }
    if (q.byPrefix.get(prefix, excludeId)) {
      throw projectError(409, 'prefix_taken', `project prefix "${prefix}" is already in use`, {
        suggestion: availablePrefix(name, excludeId),
      });
    }
  }

  function assertFolder(folder, excludeId = '') {
    if (q.byFolder.get(folder, excludeId)) {
      throw projectError(409, 'folder_taken', `project folder "${folder}" is already bound`);
    }
  }

  function runAtomic(action) {
    if (atomicFolders) return action();
    const created = [];
    atomicFolders = created;
    try {
      return store.transaction(action)();
    } catch (error) {
      for (const folder of created.reverse()) {
        try { documents.removeEmptyProjectFolder(folder); } catch (cleanupError) {
          error.cleanupError = cleanupError;
        }
      }
      throw error;
    } finally {
      atomicFolders = null;
    }
  }

  function ensureFolder(folder) {
    const result = documents.ensureProjectFolder(folder);
    if (result.created) atomicFolders.push(result.name);
    return result.name;
  }

  function allocateId(requested) {
    if (requested !== undefined) {
      if (typeof requested !== 'string' || !requested.trim()) {
        throw projectError(400, 'invalid_project_id', 'project id must be a non-empty string');
      }
      if (q.get.get(requested)) throw projectError(409, 'project_id_taken', `project id "${requested}" is already in use`);
      return requested;
    }
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const id = idFactory();
      if (typeof id === 'string' && id && !q.get.get(id)) return id;
    }
    throw projectError(409, 'project_id_unavailable', 'could not allocate a project id');
  }

  function create(input) {
    return runAtomic(() => {
      const source = input || {};
      const name = ProjectDocuments.cleanProjectName(source.name);
      assertName(name);
      const prefix = source.prefix === undefined ? availablePrefix(name) : source.prefix;
      assertPrefix(prefix, name);
      const folder = source.folder === undefined ? name : source.folder;
      if (typeof folder !== 'string' || !folder) {
        throw projectError(400, 'invalid_project_folder', 'folder must be one path segment');
      }
      assertFolder(folder);
      const description = source.description === undefined ? '' : source.description;
      if (typeof description !== 'string') {
        throw projectError(400, 'invalid_description', 'description must be a string');
      }
      const repo = source.repo === undefined ? null : gitMainRepo(source.repo);
      const machine = repo ? machineIdentity.read() : null;
      const id = allocateId(source.id);
      ensureFolder(folder);
      q.insert.run(id, name, prefix, folder, description);
      if (repo) {
        const owner = q.repoOwner.get(machine, repo);
        if (owner && owner.project_id !== id) {
          throw projectError(409, 'repo_taken', `repository "${repo}" is already attached to another project`);
        }
        q.addRepo.run(id, machine, repo);
      }
      return q.get.get(id);
    });
  }

  function update(id, changes) {
    const row = requireProject(id);
    const name = Object.hasOwn(changes, 'name') ? ProjectDocuments.cleanProjectName(changes.name) : row.name;
    const prefix = Object.hasOwn(changes, 'prefix') ? changes.prefix : row.prefix;
    const description = Object.hasOwn(changes, 'description') ? changes.description : (row.description || '');
    if (typeof description !== 'string') throw projectError(400, 'invalid_description', 'description must be a string');
    if (!row.archived_at || name !== row.name) assertName(name, id);
    assertPrefix(prefix, name, id);
    q.update.run(name, prefix, description, id);
    return q.get.get(id);
  }

  function setArchived(id, archived) {
    const row = requireProject(id);
    if (typeof archived !== 'boolean') throw projectError(400, 'invalid_archived', 'archived must be a boolean');
    if ((row.archived_at != null) === archived) return row;
    if (!archived) {
      assertName(row.name, id);
      assertPrefix(row.prefix, row.name, id);
    }
    (archived ? q.archive : q.restore).run(id);
    return q.get.get(id);
  }

  function bindFolder(id, folder) {
    return runAtomic(() => {
      const row = requireProject(id);
      if (row.folder === folder) return row;
      if (row.folder) throw projectError(409, 'folder_already_bound', `project "${id}" already has folder "${row.folder}"`);
      assertFolder(folder, id);
      ensureFolder(folder);
      q.bindFolder.run(folder, id);
      return q.get.get(id);
    });
  }

  function addRepo(id, value) {
    const row = requireProject(id);
    if (row.archived_at) {
      throw projectError(409, 'project_archived', `project "${id}" is archived`);
    }
    const repo = gitMainRepo(value);
    const machine = machineIdentity.read();
    const owner = q.repoOwner.get(machine, repo);
    if (owner && owner.project_id !== id) {
      throw projectError(409, 'repo_taken', `repository "${repo}" is already attached to another project`);
    }
    q.addRepo.run(id, machine, repo);
    return q.get.get(id);
  }

  function removeRepo(id, value) {
    requireProject(id);
    if (typeof value !== 'string' || !value.trim()) {
      throw projectError(400, 'invalid_repo', 'repository path must be a non-empty string');
    }
    const machine = machineIdentity.read();
    const savedPath = path.resolve(value);
    let removed = q.removeRepo.run(id, machine, savedPath).changes;
    let repo = savedPath;
    if (!removed) {
      try { repo = gitMainRepo(value); } catch (error) {
        if (error.code !== 'invalid_repo') throw error;
      }
      if (repo !== savedPath) removed = q.removeRepo.run(id, machine, repo).changes;
    }
    if (!removed) {
      throw projectError(404, 'repo_not_found', `repository "${repo}" is not attached to project "${id}"`);
    }
    return q.get.get(id);
  }

  function readableMachine() {
    try {
      return machineIdentity.read();
    } catch (error) {
      if (error.code !== 'machine_identity_unavailable') throw error;
      return null;
    }
  }

  function presentForMachine(row, machine) {
    return {
      id: row.id,
      name: row.name,
      prefix: row.prefix,
      folder: row.folder,
      description: row.description || '',
      archived: row.archived_at != null,
      repos: machine === null ? null : q.repos.all(row.id, machine).map(item => item.path),
    };
  }

  function present(row) {
    return presentForMachine(row, readableMachine());
  }

  function migrateLegacyRepos() {
    const columns = db.prepare('PRAGMA table_info(projects)').all();
    if (!columns.some(column => column.name === 'repo')) return;
    const rows = db.prepare("SELECT id, repo FROM projects WHERE repo IS NOT NULL AND trim(repo) <> ''").all();
    if (rows.length) {
      const machine = machineIdentity.read();
      for (const row of rows) {
        const repo = gitMainRepo(row.repo);
        const owner = q.repoOwner.get(machine, repo);
        if (owner && owner.project_id !== row.id) {
          throw projectError(409, 'repo_taken', `repository "${repo}" is already attached to another project`);
        }
        q.addRepo.run(row.id, machine, repo);
      }
    }
    db.exec('ALTER TABLE projects DROP COLUMN repo');
  }

  return {
    wasMoved: project => new MoveTableArchive(store).hasProject(project),
    documentProjectAvailable,
    documentProjects,
    suggestPrefix: name => availablePrefix(ProjectDocuments.cleanProjectName(name)),
    create,
    update,
    setArchived,
    bindFolder,
    addRepo,
    removeRepo,
    present,
    attachedRepos: () => {
      const machine = readableMachine();
      return machine === null ? null : q.machineRepos.all(machine).map(row => row.path);
    },
    list: includeArchived => {
      const machine = readableMachine();
      return records(includeArchived).map(row => presentForMachine(row, machine));
    },
    records,
    find: id => q.get.get(id) || null,
    runAtomic,
    migrateLegacyRepos,
  };
}

module.exports = { createProjectRegistry };
