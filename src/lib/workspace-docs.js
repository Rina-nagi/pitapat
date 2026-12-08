'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./atomic-file');

const DOC_FILES = Object.freeze({
  system: 'SYSTEM.md',
  user: 'USER.md',
  base: 'BASE-PROMPT.md',
  mainAgent: 'MAIN-AGENT.md',
  claude: 'CLAUDE.md',
  agents: 'AGENTS.md',
});
const DOC_LIMIT = 256 * 1024;
const HISTORY_DIRECTORY = path.join('.mousecrew', 'doc-history');
const APP_DOCS = Object.freeze({
  base: path.resolve(__dirname, '../../kit/seat/base-prompt.md'),
  mainAgent: path.resolve(__dirname, '../../kit/seat/manual/main-agent.md'),
});
const APP_FINGERPRINTS = require('../../kit/seat/factory-fingerprints.json');
const MAIN_AGENT_SWITCH = path.join('.mousecrew', 'main-agent-prompt.json');
const AGENTS_POINTER = Buffer.from('@AGENTS.md\n');
const NO_FOLLOW = fs.constants.O_NOFOLLOW || 0;

class WorkspaceDocsError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function fail(status, code, message) {
  throw new WorkspaceDocsError(status, code, message);
}

function fileNameOf(key) {
  if (!Object.hasOwn(DOC_FILES, key)) {
    fail(400, 'invalid_doc_key', `只支持 ${Object.keys(DOC_FILES).join('、')}。`);
  }
  return DOC_FILES[key];
}

function workspaceRoot(workDir) {
  const root = path.resolve(workDir);
  try {
    const stat = fs.statSync(root);
    if (!stat.isDirectory()) fail(409, 'workspace_unavailable', '工作区文件夹不存在或不是目录。');
    fs.accessSync(root, fs.constants.R_OK);
  } catch (error) {
    if (error instanceof WorkspaceDocsError) throw error;
    fail(409, 'workspace_unavailable', '工作区文件夹不存在或不是目录。');
  }
  return root;
}

function inspectFile(root, key, sourceFile = null) {
  const file = sourceFile || path.join(root, fileNameOf(key));
  let link;
  try {
    link = fs.lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return { state: 'missing', exists: false, symlink: false };
    return { state: 'unreadable', exists: true, symlink: null };
  }
  const value = { exists: true, symlink: link.isSymbolicLink() };
  try {
    const stat = fs.statSync(file);
    value.bytes = stat.size;
    value.real = fs.realpathSync(file);
    if (!stat.isFile()) return { ...value, state: 'not_file', regular: false };
    value.regular = true;
    fs.accessSync(file, fs.constants.R_OK);
    if (stat.size > DOC_LIMIT) return { ...value, state: 'too_large', readable: true };
    const contents = fs.readFileSync(file);
    if (contents.length > DOC_LIMIT) {
      return { ...value, bytes: contents.length, state: 'too_large', readable: true };
    }
    return {
      ...value,
      bytes: contents.length,
      contents,
      readable: true,
      state: contents.length ? 'ready' : 'empty',
    };
  } catch {
    return { ...value, state: 'unreadable', readable: false };
  }
}

function isClaudePointer(claude, agents) {
  if (!claude) return false;
  if (claude.contents?.equals(AGENTS_POINTER)) return true;
  return Boolean(claude.symlink && claude.real && agents?.real && claude.real === agents.real);
}

function publicStatus(key, inspected) {
  const state = {
    key,
    file: fileNameOf(key),
    state: inspected.state,
    exists: inspected.exists,
    empty: inspected.state === 'empty' ? true
      : inspected.state === 'ready' || inspected.state === 'too_large' ? false : null,
    bytes: inspected.bytes ?? null,
    symlink: inspected.symlink,
    regular: inspected.regular ?? null,
    readable: inspected.readable ?? null,
    tooLarge: inspected.state === 'too_large',
  };
  return state;
}

function status(workDir) {
  const root = workspaceRoot(workDir);
  const inspected = Object.fromEntries(Object.keys(DOC_FILES).map(key => [key, inspectFile(root, key)]));
  const docs = Object.fromEntries(Object.entries(inspected).map(([key, value]) => [key, publicStatus(key, value)]));
  const claude = inspected.claude;
  docs.claude.pointer = claude.state === 'missing' ? false
    : claude.state === 'unreadable' || claude.state === 'not_file' ? null
      : isClaudePointer(claude, inspected.agents);
  const source = (key) => {
    const { state, contents } = inspected[key];
    if (state === 'missing' || state === 'empty') return 'app';
    return state === 'ready' && isAppCopy(key, contents) ? 'app' : 'workspace';
  };
  return {
    docs,
    baseSource: source('base'),
    mainAgentSource: source('mainAgent'),
    mainAgentInclude: switchState(root),
  };
}

function readSwitch(root) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(root, MAIN_AGENT_SWITCH), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    fail(422, 'main_agent_switch_unreadable', `${MAIN_AGENT_SWITCH} 读不到。`);
  }
  if (typeof parsed?.include !== 'boolean') fail(422, 'main_agent_switch_unreadable', `${MAIN_AGENT_SWITCH} 读不到。`);
  return parsed.include;
}

function switchState(root) {
  try {
    return readSwitch(root);
  } catch (error) {
    if (error instanceof WorkspaceDocsError) return null;
    throw error;
  }
}

function mainAgentIncluded(workDir) {
  return readSwitch(path.resolve(workDir));
}

function setMainAgentIncluded(workDir, include) {
  if (typeof include !== 'boolean') fail(400, 'invalid_include', 'include 只能是 true 或 false。');
  const root = workspaceRoot(workDir);
  try {
    ensurePlainDirectory(path.join(root, '.mousecrew'));
    atomicWrite(fs, path.join(root, MAIN_AGENT_SWITCH), `${JSON.stringify({ include })}\n`);
  } catch {
    fail(500, 'main_agent_switch_failed', '「带上」没存进去，原来的没有改。');
  }
  return { include };
}

// 设置页能把出厂那份原样存进工作区；出厂那份后来改了，存下的就是旧版原文，照样算 App 自带，
// 不然从第三段挪进共用习惯的几节会在 Claude 窗口里出现两次。
function isAppCopy(key, contents) {
  const fingerprint = crypto.createHash('sha256').update(contents).digest('hex');
  return (APP_FINGERPRINTS[key] || []).includes(fingerprint);
}

function readable(inspected, file) {
  if (inspected.state === 'missing') fail(404, 'doc_missing', `${file} 还没有。`);
  if (inspected.state === 'not_file') fail(409, 'doc_not_file', `${file} 不是文件。`);
  if (inspected.state === 'too_large') fail(413, 'doc_too_large', `${file} 超过 256 KiB，不能在这里读取。`);
  if (inspected.state === 'unreadable') fail(422, 'doc_unreadable', `${file} 读不到。`);
  return inspected.contents;
}

function read(workDir, key, { source = 'workspace' } = {}) {
  const root = workspaceRoot(workDir);
  const file = fileNameOf(key);
  if (source === 'app') {
    if (!Object.hasOwn(APP_DOCS, key)) fail(400, 'invalid_doc_source', `只有 ${Object.keys(APP_DOCS).join('、')} 能读取 App 自带版本。`);
    const contents = readable(inspectFile(root, key, APP_DOCS[key]), path.basename(APP_DOCS[key]));
    return { key, file, source: 'app', content: contents.toString('utf8'), bytes: contents.length };
  }
  if (source !== 'workspace') fail(400, 'invalid_doc_source', 'source 只支持 app。');
  const contents = readable(inspectFile(root, key), file);
  return { key, file, source: 'workspace', content: contents.toString('utf8'), bytes: contents.length };
}

function ensurePlainDirectory(directory) {
  try {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('not a plain directory');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    fs.mkdirSync(directory, { mode: 0o700 });
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('not a plain directory');
  }
}

function historyDirectory(root) {
  try {
    const mousecrew = path.join(root, '.mousecrew');
    ensurePlainDirectory(mousecrew);
    const history = path.join(root, HISTORY_DIRECTORY);
    ensurePlainDirectory(history);
    fs.accessSync(history, fs.constants.W_OK);
    return history;
  } catch {
    fail(409, 'history_unavailable', '旧文件留底失败，原文件没有改。');
  }
}

function backupPrefix(file) {
  return `mousecrew-doc--${file}--`;
}

function backupNamePattern(file) {
  const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `^${backupPrefix(escaped)}\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}\\.\\d{3}Z--`
      + '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.bak$',
  );
}

function pruneBackups(directory, file, created) {
  const pattern = backupNamePattern(file);
  const backups = fs.readdirSync(directory).filter(name => pattern.test(name))
    .map((name) => {
      const target = path.join(directory, name);
      const stat = fs.lstatSync(target, { bigint: true });
      return stat.isFile() && !stat.isSymbolicLink() ? { name, target, mtimeNs: stat.mtimeNs } : null;
    }).filter(Boolean)
    .sort((left, right) => {
      if (left.mtimeNs !== right.mtimeNs) return left.mtimeNs > right.mtimeNs ? -1 : 1;
      return right.name.localeCompare(left.name);
    });
  try {
    for (const backup of backups.slice(20)) fs.unlinkSync(backup.target);
  } catch {
    try { fs.unlinkSync(created); } catch { /* the original document is still untouched */ }
    fail(409, 'history_unavailable', '旧文件留底失败，原文件没有改。');
  }
}

function backup(root, file, contents) {
  const directory = historyDirectory(root);
  const stamp = new Date().toISOString().replaceAll(':', '-');
  const name = `${backupPrefix(file)}${stamp}--${crypto.randomUUID()}.bak`;
  const target = path.join(directory, name);
  let created = false;
  try {
    const fd = fs.openSync(target, 'wx', 0o600);
    created = true;
    try {
      fs.writeFileSync(fd, contents);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(target, 0o600);
    pruneBackups(directory, file, target);
    return name;
  } catch (error) {
    if (error instanceof WorkspaceDocsError) throw error;
    if (created) {
      try { fs.unlinkSync(target); } catch { /* the original document is still untouched */ }
    }
    fail(409, 'history_unavailable', '旧文件留底失败，原文件没有改。');
  }
}

function currentDocument(root, key) {
  const file = fileNameOf(key);
  const target = path.join(root, file);
  let link;
  try {
    link = fs.lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false, file, target };
    fail(422, 'doc_unreadable', `${file} 读不到。`);
  }
  if (link.isSymbolicLink()) fail(409, 'doc_symlink', `${file} 是软链，App 不会替你改。`);
  if (!link.isFile()) fail(409, 'doc_not_file', `${file} 不是文件。`);
  let fd;
  try {
    fs.accessSync(target, fs.constants.R_OK);
    fd = fs.openSync(target, fs.constants.O_RDONLY | NO_FOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) fail(409, 'doc_not_file', `${file} 不是文件。`);
    const contents = fs.readFileSync(fd);
    return { exists: true, file, target, contents, mode: stat.mode & 0o777 };
  } catch (error) {
    if (error instanceof WorkspaceDocsError) throw error;
    fail(422, 'doc_unreadable', `${file} 读不到。`);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function validateContent(content) {
  if (typeof content !== 'string') fail(400, 'invalid_content', 'content 必须是字符串。');
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.length > DOC_LIMIT) fail(413, 'content_too_large', '内容超过 256 KiB。');
  return bytes;
}

function write(workDir, key, content) {
  const root = workspaceRoot(workDir);
  const bytes = validateContent(content);
  const current = currentDocument(root, key);
  const backupFile = current.exists && current.contents.length ? backup(root, current.file, current.contents) : null;
  const temporary = path.join(root, `.${current.file}.mousecrew-${crypto.randomUUID()}.tmp`);
  let created = false;
  try {
    const fd = fs.openSync(temporary, 'wx');
    created = true;
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (current.exists) fs.chmodSync(temporary, current.mode);
    fs.renameSync(temporary, current.target);
    created = false;
    return { key, file: current.file, bytes: bytes.length, backedUp: backupFile, created: !current.exists };
  } catch {
    fail(500, 'doc_write_failed', '文件没写进去，旧内容没有改。');
  } finally {
    if (created) {
      try { fs.unlinkSync(temporary); } catch { /* do not hide the write failure */ }
    }
  }
}

function clear(workDir, key) {
  const root = workspaceRoot(workDir);
  const current = currentDocument(root, key);
  if (!current.exists) return { key, file: current.file, deleted: false, backedUp: null };
  const backupFile = current.contents.length ? backup(root, current.file, current.contents) : null;
  try {
    fs.unlinkSync(current.target);
    return { key, file: current.file, deleted: true, backedUp: backupFile };
  } catch {
    fail(500, 'doc_delete_failed', '文件没删掉，原内容没有改。');
  }
}

module.exports = {
  APP_DOCS,
  DOC_FILES,
  DOC_LIMIT,
  HISTORY_DIRECTORY,
  MAIN_AGENT_SWITCH,
  WorkspaceDocsError,
  backup,
  clear,
  fileNameOf,
  isClaudePointer,
  isAppCopy,
  mainAgentIncluded,
  read,
  setMainAgentIncluded,
  status,
  write,
};
