const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { deviceNamePrefix, unsafeSegment, aliasOfExistingEntry } = require('./windows-names');

const CONFIRMATIONS_FILE = '.confirmations.json';
const WATCH_DEBOUNCE_MS = 120;
const RESCAN_MS = 10_000;

function clientError(message, code = 'invalid_project_document') {
  const error = new Error(message);
  error.code = code;
  error.statusCode = 400;
  return error;
}

function notFound(message) {
  const error = new Error(message);
  error.code = 'project_document_not_found';
  error.statusCode = 404;
  return error;
}

function conflict(message, code = 'project_exists') {
  const error = new Error(message);
  error.code = code;
  error.statusCode = 409;
  return error;
}

function inside(candidate, parent) {
  const relative = path.relative(parent, candidate);
  return relative !== '' && relative !== '..'
    && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function isMarkdown(name) {
  return path.extname(name).toLowerCase() === '.md';
}

function cleanProjectName(value) {
  if (typeof value !== 'string') throw clientError('project name must be a string');
  let name = value.normalize('NFC')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[ .]+|[ .]+$/g, '');
  name = [...name].slice(0, 60).join('').replace(/[ .]+$/g, '');
  name = deviceNamePrefix(name);
  if (!name) throw clientError('project name is empty after cleaning');
  return name;
}

function requireLeaf(value, kind) {
  if (typeof value !== 'string' || !value || value === '.' || value === '..'
      || /[\u0000-\u001f\u007f]/.test(value)
      || path.basename(value) !== value || value.includes('/') || value.includes('\\')
      || unsafeSegment(value)) {
    throw clientError(`${kind} name must be one path segment`, `invalid_${kind}_name`);
  }
  return value;
}

function contentHash(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function isTemporaryName(name) {
  return name === '.DS_Store' || name.startsWith('.#') || /^#.*#$/.test(name)
    || name.startsWith('~$') || name.endsWith('~')
    || /\.(swp|swo|tmp|temp)$/i.test(name);
}

class ProjectDocuments {
  constructor({ projectsDir, publishChange = () => {}, now = () => new Date(), debounceMs = WATCH_DEBOUNCE_MS, rescanMs = RESCAN_MS }) {
    const configuredRoot = path.resolve(projectsDir);
    fs.mkdirSync(configuredRoot, { recursive: true });
    const configuredStat = fs.lstatSync(configuredRoot);
    if (configuredStat.isSymbolicLink() || !configuredStat.isDirectory()) {
      throw new Error('projectsDir must be a plain directory, not a symbolic link');
    }
    this.root = fs.realpathSync(configuredRoot);
    this.publishChange = publishChange;
    this.now = now;
    this.debounceMs = debounceMs;
    this.timers = new Map();
    this.pendingChanges = new Map();
    this.prepareRoot();
    this.snapshots = this.readSnapshots();
    this.watcher = fs.watch(this.root, { recursive: true }, (_event, filename) => {
      this.onChange(filename);
    });
    this.rescan = setInterval(() => this.rescanProjects(), rescanMs);
    this.rescan.unref?.();
  }

  prepareRoot() {
    const stat = fs.lstatSync(this.root);
    if (stat.isSymbolicLink() || !stat.isDirectory() || fs.realpathSync(this.root) !== this.root) {
      throw new Error('projectsDir must remain a plain directory');
    }
    return this.root;
  }

  detach() {
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    clearInterval(this.rescan);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.pendingChanges.clear();
  }

  rescanProjects() {
    try {
      const current = this.readSnapshots();
      for (const project of new Set([...this.snapshots.keys(), ...current.keys()])) {
        if (this.snapshots.get(project) !== current.get(project)) this.onChange(project);
      }
    } catch {
      // A file going away under this read: skip the round, the next one compares afresh.
    }
  }

  onChange(filename) {
    if (!filename) return;
    const parts = String(filename).split(/[\\/]/).filter(Boolean);
    if (!parts.length || parts.length > 2) return;
    const project = parts[0];
    const document = parts[1] || null;
    try {
      requireLeaf(project, 'project');
      if (document && isTemporaryName(document)) return;
      if (document && document !== CONFIRMATIONS_FILE && !isMarkdown(document)) return;
    } catch {
      return;
    }
    const changedDocument = document && isMarkdown(document) ? document : null;
    const pending = this.pendingChanges.get(project) || { namedDocuments: new Set() };
    // macOS may report the project directory as well as (or instead of) the file.
    // Directory-only reports must not erase one concrete Markdown name from the same burst.
    if (changedDocument) pending.namedDocuments.add(changedDocument);
    this.pendingChanges.set(project, pending);
    clearTimeout(this.timers.get(project));
    const timer = setTimeout(() => {
      this.timers.delete(project);
      const change = this.pendingChanges.get(project);
      this.pendingChanges.delete(project);
      const existed = this.snapshots.has(project);
      const previous = this.snapshots.get(project);
      let current;
      try {
        current = this.projectFingerprint(project);
      } catch {
        return;
      }
      if ((!existed && current === null) || (existed && current === previous)) return;
      if (current === null) this.snapshots.delete(project);
      else this.snapshots.set(project, current);
      const documents = [...change.namedDocuments];
      this.publishChange({
        type: 'project_documents_changed',
        project,
        document: existed && current !== null && documents.length === 1 ? documents[0] : null,
      });
    }, this.debounceMs);
    if (timer.unref) timer.unref();
    this.timers.set(project, timer);
  }

  readSnapshots() {
    const snapshots = new Map();
    for (const entry of fs.readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const fingerprint = this.projectFingerprint(entry.name);
      if (fingerprint !== null) snapshots.set(entry.name, fingerprint);
    }
    return snapshots;
  }

  projectFingerprint(project) {
    let projectDir;
    try {
      projectDir = this.projectDirectory(project);
    } catch (error) {
      if (error.statusCode === 400 || error.statusCode === 404) return null;
      throw error;
    }
    const files = [];
    for (const entry of fs.readdirSync(projectDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink()
          || (!isMarkdown(entry.name) && entry.name !== CONFIRMATIONS_FILE)) continue;
      const stat = fs.statSync(path.join(projectDir, entry.name), { bigint: true });
      files.push(`${entry.name}\0${stat.size}\0${stat.mtimeNs}`);
    }
    return files.sort().join('\n');
  }

  listProjects() {
    const root = this.prepareRoot();
    const projects = [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      let projectDir;
      try {
        projectDir = this.projectDirectory(entry.name);
      } catch (error) {
        if (error.statusCode === 400 || error.statusCode === 404) continue;
        throw error;
      }
      const files = fs.readdirSync(projectDir, { withFileTypes: true });
      let modifiedMs = fs.statSync(projectDir).mtimeMs;
      let hasFeatureMap = false;
      for (const file of files) {
        if (!file.isFile() || file.isSymbolicLink()) continue;
        if (file.name === 'feature-map.md') hasFeatureMap = true;
        if (isMarkdown(file.name) || file.name === CONFIRMATIONS_FILE) {
          modifiedMs = Math.max(modifiedMs, fs.statSync(path.join(projectDir, file.name)).mtimeMs);
        }
      }
      projects.push({
        name: entry.name,
        modifiedAt: new Date(modifiedMs).toISOString(),
        hasFeatureMap,
      });
    }
    return projects.sort((a, b) => a.name.localeCompare(b.name, 'en'));
  }

  ensureProjectFolder(requestedName) {
    const root = this.prepareRoot();
    const name = requireLeaf(requestedName, 'project');
    const target = path.join(root, name);
    if (!inside(target, root)) throw clientError('project name leaves projectsDir', 'invalid_project_name');
    if (process.platform === 'win32') {
      const probe = aliasOfExistingEntry(root, name);
      if (probe.unknown) {
        throw clientError(`project folder "${name}" cannot be told apart from another name: ${probe.unknown}`,
          'invalid_project_folder');
      }
      if (probe.alias) {
        throw clientError(`project folder "${name}" is another name for "${probe.alias}"`, 'invalid_project_folder');
      }
    }
    try {
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw clientError(`project folder "${name}" must be a plain directory`, 'invalid_project_folder');
      }
      if (!inside(fs.realpathSync(target), root)) {
        throw clientError(`project folder "${name}" leaves projectsDir`, 'invalid_project_folder');
      }
      return { name, created: false };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    fs.mkdirSync(target);
    // The creator knows the folder appeared; the watcher is best-effort (macOS drops events under load).
    this.snapshots.set(name, this.projectFingerprint(name));
    this.publishChange({ type: 'project_documents_changed', project: name, document: null });
    return { name, created: true };
  }

  removeEmptyProjectFolder(name) {
    fs.rmdirSync(this.projectDirectory(name));
    this.snapshots.delete(name);
    // A rolled-back creation must not leave clients holding a folder that no longer exists.
    this.publishChange({ type: 'project_documents_changed', project: name, document: null });
  }

  readDocument(project, document) {
    const { projectDir, file } = this.documentPath(project, document);
    const markdown = fs.readFileSync(file, 'utf8');
    return this.documentRecord(project, document, projectDir, file, markdown);
  }

  confirmDocument(project, document, expectedHash) {
    if (typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/.test(expectedHash)) {
      throw clientError('contentHash must be the SHA-256 hash returned by the document read', 'content_hash_required');
    }
    const { projectDir, file } = this.documentPath(project, document);
    const markdown = fs.readFileSync(file, 'utf8');
    const currentHash = contentHash(markdown);
    if (currentHash !== expectedHash) {
      throw conflict('document changed after it was read; reload it before confirming', 'document_changed');
    }
    const records = this.readConfirmations(projectDir);
    records.push({
      document,
      contentHash: currentHash,
      confirmedAt: this.now().toISOString(),
      actor: 'human',
    });
    this.writeConfirmations(projectDir, records);
    return this.documentRecord(project, document, projectDir, file, markdown, records);
  }

  projectDirectory(project) {
    const root = this.prepareRoot();
    requireLeaf(project, 'project');
    const candidate = path.join(root, project);
    let stat;
    try {
      stat = fs.lstatSync(candidate);
    } catch (error) {
      if (error.code === 'ENOENT') throw notFound(`project "${project}" was not found`);
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw notFound(`project "${project}" was not found`);
    const resolved = fs.realpathSync(candidate);
    if (!inside(resolved, root)) throw notFound(`project "${project}" was not found`);
    return resolved;
  }

  documentPath(project, document) {
    const projectDir = this.projectDirectory(project);
    requireLeaf(document, 'document');
    if (!isMarkdown(document)) throw clientError('only Markdown documents can be read', 'markdown_required');
    const candidate = path.join(projectDir, document);
    let stat;
    try {
      stat = fs.lstatSync(candidate);
    } catch (error) {
      if (error.code === 'ENOENT') throw notFound(`document "${document}" was not found`);
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) throw notFound(`document "${document}" was not found`);
    const resolved = fs.realpathSync(candidate);
    if (!inside(resolved, projectDir)) throw notFound(`document "${document}" was not found`);
    return { projectDir, file: resolved };
  }

  documentRecord(project, document, projectDir, file, markdown, knownRecords = null) {
    const hash = contentHash(markdown);
    const records = knownRecords || this.readConfirmations(projectDir);
    const latest = records.findLast((record) => record.document === document) || null;
    return {
      project,
      name: document,
      markdown,
      contentHash: hash,
      modifiedAt: fs.statSync(file).mtime.toISOString(),
      confirmation: {
        state: !latest ? 'unconfirmed' : latest.contentHash === hash ? 'current' : 'changed',
        confirmedAt: latest ? latest.confirmedAt : null,
        confirmedBy: latest ? latest.actor : null,
      },
    };
  }

  readConfirmations(projectDir) {
    const file = path.join(projectDir, CONFIRMATIONS_FILE);
    let stat;
    try {
      stat = fs.lstatSync(file);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile() || !inside(fs.realpathSync(file), projectDir)) {
      throw new Error(`${CONFIRMATIONS_FILE} must be a plain file inside the project directory`);
    }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed) || parsed.some((record) => (
      !record || typeof record !== 'object' || typeof record.document !== 'string'
      || !/^[a-f0-9]{64}$/.test(record.contentHash) || typeof record.confirmedAt !== 'string'
      || record.actor !== 'human'
    ))) {
      throw new Error(`${CONFIRMATIONS_FILE} must contain an array of confirmation records`);
    }
    return parsed;
  }

  writeConfirmations(projectDir, records) {
    const target = path.join(projectDir, CONFIRMATIONS_FILE);
    try {
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink() || !stat.isFile() || !inside(fs.realpathSync(target), projectDir)) {
        throw new Error(`${CONFIRMATIONS_FILE} must be a plain file inside the project directory`);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const temporary = path.join(projectDir, `.${CONFIRMATIONS_FILE}.${crypto.randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temporary, `${JSON.stringify(records, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, target);
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch { /* no temporary file remains */ }
      throw error;
    }
  }
}

ProjectDocuments.cleanProjectName = cleanProjectName;
module.exports = ProjectDocuments;
