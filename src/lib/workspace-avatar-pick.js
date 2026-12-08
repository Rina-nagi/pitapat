'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const expandTilde = require('./expand-tilde');
const workspaceAvatarPath = require('./workspace-avatar-path');
const { atomicWrite } = require('./atomic-file');
const ensureMousecrewIgnore = require('./mousecrew-dir-ignore');

const PRESENT = 'an avatar.png is already there';
const LIBRARY_DIR = path.join(__dirname, '..', '..', 'kit', 'workspace-avatars');
const LIBRARY_FILES = [
  'mouse-01.png', 'mouse-02.png', 'mouse-03.png', 'mouse-04.png',
  'mouse-05.png', 'mouse-06.png', 'mouse-07.png', 'mouse-08.png',
];

function readLibrary(fsImpl) {
  const pictures = [];
  for (const name of LIBRARY_FILES) {
    try {
      pictures.push({ name, bytes: fsImpl.readFileSync(path.join(LIBRARY_DIR, name)) });
    } catch {}
  }
  return pictures;
}

function readHeld(target, size, fsImpl) {
  let fd;
  try {
    fd = fsImpl.openSync(target, 'r');
  } catch {
    return null;
  }
  try {
    const opened = fsImpl.fstatSync(fd);
    if (!opened.isFile() || opened.size !== size) return null;
    const buffer = Buffer.alloc(size + 1);
    return buffer.subarray(0, fsImpl.readSync(fd, buffer, 0, size + 1, 0));
  } catch {
    return null;
  } finally {
    try { fsImpl.closeSync(fd); } catch {}
  }
}

function heldBy(workDir, pictures, fsImpl, homeDir) {
  const target = workspaceAvatarPath(expandTilde(workDir, homeDir));
  let judged;
  try {
    judged = fsImpl.statSync(target);
  } catch {
    return -1;
  }
  if (!judged.isFile()) return -1;
  const sameSize = pictures.filter(picture => picture.bytes.length === judged.size);
  if (!sameSize.length) return -1;
  const bytes = readHeld(target, judged.size, fsImpl);
  if (!bytes) return -1;
  return pictures.indexOf(sameSize.find(picture => picture.bytes.equals(bytes)));
}

function leastHeld(pictures, workspaces, skipId, fsImpl, homeDir) {
  const held = pictures.map(() => 0);
  for (const workspace of workspaces) {
    if (workspace.id === skipId) continue;
    const index = heldBy(workspace.workDir, pictures, fsImpl, homeDir);
    if (index >= 0) held[index] += 1;
  }
  const fewest = Math.min(...held);
  const offered = pictures.filter((picture, index) => held[index] === fewest);
  return offered[Math.floor(Math.random() * offered.length)];
}

function isFolder(directory, fsImpl) {
  try {
    return fsImpl.statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

function isAbsent(target, fsImpl) {
  try {
    fsImpl.lstatSync(target);
    return 'present';
  } catch (error) {
    return error.code === 'ENOENT' ? 'absent' : 'unreadable';
  }
}

function writeAvatar(workDir, target, bytes, fsImpl) {
  const ignore = ensureMousecrewIgnore(workDir, fsImpl);
  if (ignore.warning) return { written: false, reason: ignore.warning };
  try {
    atomicWrite(fsImpl, target, bytes, 0o644);
  } catch (error) {
    return { written: false, reason: `the avatar could not be written (${error.code || error.message})` };
  }
  return { written: true };
}

function pickWorkspaceAvatar({
  workDir, workspaces = [], skipId = null, fs: fsImpl = fs, homeDir = os.homedir(),
} = {}) {
  const folder = expandTilde(workDir, homeDir);
  if (!isFolder(folder, fsImpl)) return { written: false, reason: 'the workspace folder is not there' };
  const target = workspaceAvatarPath(folder);
  const state = isAbsent(target, fsImpl);
  if (state === 'present') return { written: false, reason: PRESENT };
  if (state === 'unreadable') return { written: false, reason: 'the workspace\'s avatar.png cannot be judged' };
  const pictures = readLibrary(fsImpl);
  if (!pictures.length) return { written: false, reason: 'the bundled avatar library cannot be read' };
  const chosen = leastHeld(pictures, workspaces, skipId, fsImpl, homeDir);
  const outcome = writeAvatar(folder, target, chosen.bytes, fsImpl);
  return outcome.written ? { ...outcome, file: target, picture: chosen.name } : outcome;
}

function fillLog(level, code, text) {
  return { level, kind: 'workspace-avatar-fill', code, text };
}

function fillMissingWorkspaceAvatars({ workspaces, fs: fsImpl = fs, homeDir = os.homedir() }) {
  const logs = [];
  let filled = 0;
  for (const workspace of workspaces) {
    const outcome = pickWorkspaceAvatar({ workDir: workspace.workDir, workspaces, skipId: workspace.id, fs: fsImpl, homeDir });
    if (outcome.written) filled += 1;
    else if (outcome.reason !== PRESENT) logs.push(fillLog('warn', 'not_written', `工作区头像没补上：${workspace.id}（${outcome.reason}）`));
  }
  if (filled) logs.push(fillLog('info', 'filled', `工作区头像补齐：${filled} 个工作区从库里抽了头像`));
  return logs;
}

module.exports = { pickWorkspaceAvatar, fillMissingWorkspaceAvatars };