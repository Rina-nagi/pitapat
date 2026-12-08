const fs = require('node:fs');
const path = require('node:path');
const withDeadline = require('../../kit/import/withDeadline');
const { gitMainRepoAsync } = require('./git-main-repo');
const { appOwned, appOwnedOnly, appOwnedRoots } = require('./project-candidates');

// Never descend into these while scanning. The table lives only here — the
// route, the frontend, and the docs all read behavior off this one list.
const SKIP_DIRS = new Set([
  'node_modules', 'Library', 'Applications', 'Movies', 'Music', 'Pictures',
  'Public', 'vendor', 'Pods', 'dist', 'build', 'target',
]);
const MAX_DEPTH = 3;

function scanError(code, statusCode) {
  const error = new Error(code);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

module.exports = function createProjectFolderScan({
  projects,
  homeDir,
  workspaceRoot = null,
  projectsDir = null,
  dataDir = null,
  now = Date.now,
  requestTimeoutMs = 20_000,
  gitConcurrency = 4,
  dirLimit = 5000,
  resolveRepo = gitMainRepoAsync,
}) {
  if (!projects || typeof projects.attachedRepos !== 'function') throw new TypeError('project registry is required');
  if (typeof homeDir !== 'string' || !homeDir) throw new TypeError('homeDir is required');

  async function scan(root) {
    if (typeof root !== 'string' || !path.isAbsolute(root)) {
      throw scanError('invalid_root', 400);
    }
    const directory = path.resolve(root);
    const deadline = now() + requestTimeoutMs;
    let truncated = false;
    let gitUnavailable = false;
    let gitTimeouts = 0;

    // A deadline already spent during root handling is truncation, not a
    // permission fault: the scan answers what it found (nothing yet) with
    // truncated:true. Only real access errors map to 403 root_unreadable.
    const timedOut = () => ({
      root, rootIsRepo: false, candidates: [], attachedCount: 0,
      unreadableCount: 0, truncated: true,
    });

    let stat;
    try {
      stat = await withDeadline(() => fs.promises.stat(directory), { deadline, now });
    } catch (error) {
      if (error.code === 'source_timeout') return timedOut();
      throw scanError(error.code === 'ENOENT' || error.code === 'ENOTDIR'
        ? 'root_not_found' : 'root_unreadable', error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 404 : 403);
    }
    if (!stat.isDirectory()) throw scanError('root_not_directory', 400);
    let realRoot;
    try {
      realRoot = await withDeadline(() => fs.promises.realpath(directory), { deadline, now });
    } catch (error) {
      if (error.code === 'source_timeout') return timedOut();
      realRoot = directory;
    }

    // The root must be listable before anything else is answered — a stat-able
    // but unreadable root is a 403 even when it sits inside a repository.
    let rootEntries;
    try {
      rootEntries = await withDeadline(
        () => fs.promises.readdir(realRoot, { withFileTypes: true }), { deadline, now },
      );
    } catch (error) {
      if (error.code === 'source_timeout') return timedOut();
      throw scanError(error.code === 'ENOENT' ? 'root_not_found' : 'root_unreadable',
        error.code === 'ENOENT' ? 404 : 403);
    }

    const registered = projects.attachedRepos();
    const attachedRepos = new Set(registered || []);
    let owned;
    try {
      owned = await appOwnedRoots(
        { homeDir, workspaceRoot, projectsDir, dataDir, now }, deadline,
      );
    } catch (error) {
      if (error.code === 'source_timeout') return timedOut();
      throw error;
    }

    // A root already inside a repository answers for itself: one candidate, no descent.
    try {
      const repo = await resolveRepo(realRoot, { deadline, now });
      const attached = attachedRepos.has(repo);
      const excluded = appOwned(repo, owned);
      const candidates = attached || excluded ? [] : [{
        repo, name: path.basename(repo), dirs: [realRoot], sources: [],
        lastActiveAt: stat.mtime.toISOString(),
      }];
      return {
        root, rootIsRepo: true, candidates,
        attachedCount: attached ? 1 : 0, unreadableCount: 0, truncated: false,
      };
    } catch (error) {
      if (error.code === 'git_unavailable') {
        return {
          root, rootIsRepo: false, candidates: [],
          attachedCount: 0, unreadableCount: 0, truncated: false,
          skipped: [{ source: 'git', reason: 'no-git', count: 1 }],
        };
      }
      if (error.code === 'git_timeout' || error.code === 'source_timeout') {
        gitTimeouts += 1;
      } else if (error.code !== 'invalid_repo') {
        throw error;
      }
    }

    // Scanning an App-owned root itself cannot produce outside candidates, and
    // walking it would only collect the App's own machinery. The home directory
    // is NOT covered here: only the exact home path is barred from candidacy,
    // repositories under home are ordinary finds.
    if (appOwnedOnly(realRoot, owned)) {
      return {
        root, rootIsRepo: false, candidates: [], attachedCount: 0,
        unreadableCount: 0, truncated: false,
      };
    }

    // Fold work happens while the walk proceeds: every found .git directory is
    // resolved to its main repo as soon as a git worker is free, so a deadline
    // that lands mid-walk still returns whatever already resolved.
    const foundQueue = [];
    const wakers = new Set();
    let walkDone = false;
    const byRepo = new Map();
    const attachedSeen = new Set();
    let attachedCount = 0;
    let unreadableCount = 0;

    async function foldWorker() {
      while (!gitUnavailable) {
        if (foundQueue.length === 0) {
          if (walkDone) return;
          await new Promise(resolve => wakers.add(resolve));
          continue;
        }
        const item = foundQueue.shift();
        if (appOwnedOnly(item.dir, owned)) continue;
        let repo;
        try {
          repo = await resolveRepo(item.dir, { deadline, now });
        } catch (error) {
          if (error.code === 'git_unavailable') gitUnavailable = true;
          else if (error.code === 'git_timeout' || error.code === 'source_timeout') gitTimeouts += 1;
          continue;
        }
        if (attachedRepos.has(repo)) {
          if (!attachedSeen.has(repo)) {
            attachedSeen.add(repo);
            attachedCount += 1;
          }
          continue;
        }
        if (appOwned(repo, owned)) continue;
        let candidate = byRepo.get(repo);
        if (!candidate) {
          candidate = { repo, name: path.basename(repo), dirs: new Set(), lastActiveAt: null };
          byRepo.set(repo, candidate);
        }
        candidate.dirs.add(item.dir);
        if (item.modified && (!candidate.lastActiveAt || item.modified > candidate.lastActiveAt)) {
          candidate.lastActiveAt = item.modified;
        }
      }
    }
    const workers = Promise.all(Array.from({ length: gitConcurrency }, () => foldWorker()));

    async function modifiedAt(dir) {
      try {
        return (await withDeadline(
          () => fs.promises.stat(path.join(dir, '.git')), { deadline, now },
        )).mtime.toISOString();
      } catch { /* raced away or out of time */ }
      try {
        return (await withDeadline(() => fs.promises.stat(dir), { deadline, now })).mtime.toISOString();
      } catch { /* raced away or out of time */ }
      return null;
    }

    // Depth-first, read-on-visit: every directory's .git check happens
    // immediately after ITS OWN read, so one slow sibling can never starve
    // the checks of directories already read — found repos fold into the
    // partial result while later reads race the deadline.
    let dirsRead = 1;
    async function visit(dir, depth, preEntries) {
      let entries = preEntries;
      if (!entries) {
        if (now() >= deadline || dirsRead >= dirLimit) {
          truncated = true;
          return;
        }
        try {
          dirsRead += 1;
          entries = await withDeadline(
            () => fs.promises.readdir(dir, { withFileTypes: true }), { deadline, now },
          );
        } catch (error) {
          if (error.code === 'source_timeout') {
            truncated = true;
            return;
          }
          if (error.code !== 'ENOENT') unreadableCount += 1;
          return;
        }
      }
      if (entries.some(entry => entry.name === '.git')) {
        const item = { dir, modified: await modifiedAt(dir) };
        foundQueue.push(item);
        for (const wake of wakers) wake();
        wakers.clear();
        return;
      }
      if (depth >= MAX_DEPTH) return;
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
        await visit(path.join(dir, entry.name), depth + 1, null);
      }
    }
    await visit(realRoot, 0, rootEntries);

    walkDone = true;
    for (const wake of wakers) wake();
    wakers.clear();
    await workers;

    if (gitUnavailable) {
      return {
        root, rootIsRepo: false, candidates: [], attachedCount: 0,
        unreadableCount, truncated: true,
        skipped: [{ source: 'git', reason: 'no-git', count: 1 }],
      };
    }
    if (gitTimeouts > 0) truncated = true;
    const candidates = [...byRepo.values()].map(candidate => ({
      repo: candidate.repo,
      name: candidate.name,
      dirs: [...candidate.dirs].sort(),
      sources: [],
      lastActiveAt: candidate.lastActiveAt,
    })).sort((left, right) => {
      const leftTime = left.lastActiveAt ? Date.parse(left.lastActiveAt) : -Infinity;
      const rightTime = right.lastActiveAt ? Date.parse(right.lastActiveAt) : -Infinity;
      return rightTime - leftTime || left.repo.localeCompare(right.repo);
    });
    return {
      root, rootIsRepo: false, candidates, attachedCount, unreadableCount, truncated,
      ...(gitTimeouts > 0 ? { skipped: [{ source: 'git', reason: 'timeout', count: gitTimeouts }] } : {}),
    };
  }

  return { scan };
};
