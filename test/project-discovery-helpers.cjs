const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const createProjectFolderScan = require('../src/lib/project-folder-scan');

function git(directory, ...args) {
  return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
}

function createRepo(directory) {
  fs.mkdirSync(directory, { recursive: true });
  git(directory, 'init', '-q', '-b', 'main');
  git(directory, 'config', 'user.email', 'test@example.com');
  git(directory, 'config', 'user.name', 'test');

  fs.writeFileSync(path.join(directory, 'tracked.txt'), 'tracked');
  git(directory, 'add', '.');
  git(directory, 'commit', '-q', '-m', 'initial');
  return fs.realpathSync(directory);
}

function writeCodex(codexHome, payload, mtime) {
  const stamp = new Date(payload.timestamp).toISOString();
  const day = path.join(codexHome, 'sessions', ...stamp.slice(0, 10).split('-'));
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, `rollout-${stamp.slice(0, 19).replaceAll(':', '-')}-${randomUUID()}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify({ type: 'session_meta', payload })}\nSECOND-LINE-MARKER`);
  fs.utimesSync(file, mtime, mtime);
  return file;
}

function folderScanService(root, overrides = {}) {
  return createProjectFolderScan({
    projects: { attachedRepos: () => [] },
    homeDir: path.join(root, 'home'),
    ...overrides,
  });
}

module.exports = { git, createRepo, writeCodex, folderScanService, createProjectFolderScan };
