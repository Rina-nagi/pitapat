const fs = require('node:fs');
const path = require('node:path');
const claudeProjectDirectory = require('../../kit/import/claudeProjectDirectory');
const parseClaudeBackgroundOutput = require('./runners/claude-background-output');

function resolveFile(runtime, taskId) {
  if (typeof taskId !== 'string' || !/^[a-zA-Z0-9-]+$/.test(taskId)) throw new Error('invalid id');
  const entry = runtime.backgroundLedger.getEntry(runtime.localSessionId, taskId);
  if (!entry) throw new Error('unknown task');
  const cfg = runtime.cfg;
  let file;
  let root;
  if (entry.kind === 'agent') {
    if (typeof runtime.sessionId !== 'string' || !/^[a-zA-Z0-9-]+$/.test(runtime.sessionId)) throw new Error('invalid session');
    root = path.join(fs.realpathSync(cfg.claudeHome), 'projects', claudeProjectDirectory(cfg.workDir), runtime.sessionId, 'subagents');
    file = path.join(root, `agent-${taskId}.jsonl`);
  } else if (entry.kind === 'pi') {
    root = path.join(fs.realpathSync(cfg.workDir), '.mousecrew', 'background', cfg.id, 'logs');
    file = path.join(root, `${taskId}.log`);
  } else {
    file = entry.outputFile;
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('missing output');
  }
  const real = fs.realpathSync(file);
  if (root) {
    const realRoot = fs.realpathSync(root);
    if (realRoot !== root || path.dirname(real) !== realRoot) throw new Error('outside root');
  } else {
    const parts = real.split(path.sep);
    const tail = [`claude-${process.getuid()}`, claudeProjectDirectory(cfg.workDir), runtime.sessionId, 'tasks', `${taskId}.output`];
    if (parts.slice(-tail.length).some((part, i) => part !== tail[i])) throw new Error('outside session');
  }
  return { entry, real };
}

function openStable(file) {
  const before = fs.statSync(file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || fs.realpathSync(file) !== file) {
      throw new Error('not a stable file');
    }
    return { fd, stat };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function readTail(fd, size, bytes) {
  const length = Math.min(size, bytes);
  const buffer = Buffer.alloc(length);
  const read = fs.readSync(fd, buffer, 0, length, size - length);
  return buffer.subarray(0, read).toString('utf8');
}

function readBackgroundOutput(runtime, taskId) {
  try {
    const { entry, real } = resolveFile(runtime, taskId);
    const { fd, stat } = openStable(real);
    try {
      const base = { sessionId: runtime.localSessionId, taskId, runId: entry.runId,
        kind: entry.kind, status: entry.status };
      if (entry.kind === 'agent') {
        const { steps, truncated } = parseClaudeBackgroundOutput(fs.readFileSync(fd, 'utf8'));
        return { ...base, text: null, steps, truncated };
      }
      const length = Math.min(stat.size, 256 * 1024);
      const bytes = Buffer.alloc(length);
      const read = fs.readSync(fd, bytes, 0, length, stat.size - length);
      return { ...base, text: bytes.subarray(0, read).toString('utf8'), steps: null, truncated: stat.size > length };
    } finally { fs.closeSync(fd); }
  } catch {
    runtime._say('warn', 'background task output unavailable');
    throw new Error('取不到');
  }
}

function readBackgroundOutputTail(runtime, taskId, bytes = 64 * 1024) {
  try {
    const { real } = resolveFile(runtime, taskId);
    const { fd, stat } = openStable(real);
    try { return readTail(fd, stat.size, bytes); } finally { fs.closeSync(fd); }
  } catch {
    return null;
  }
}

module.exports = readBackgroundOutput;
module.exports.readBackgroundOutputTail = readBackgroundOutputTail;