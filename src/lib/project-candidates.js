const fs = require('node:fs');
const path = require('node:path');
const codexHome = require('../../kit/import/codexHome');
const { defaultClaudeHome } = require('../config');
const decodeClaudeProjectDirectory = require('../../kit/import/decodeClaudeProjectDirectory');
const recentCodexSessionFiles = require('./recent-codex-session-files');
const readCodexSessionCwd = require('../../kit/import/readCodexSessionCwd');
const withDeadline = require('../../kit/import/withDeadline');
const { gitMainRepoAsync } = require('./git-main-repo');
const { isInside } = require('./path-boundary');

const SOURCE_ORDER = ['workspace', 'claude-code', 'codex', 'git', 'registry'];
const REASON_ORDER = ['unreadable', 'denied', 'timeout', 'no-git', 'too-long', 'machine-unreadable'];

const inside = (candidate, parent) => parent && isInside(parent, candidate);

function failureReason(code) {
  return code === 'EACCES' || code === 'EPERM' ? 'denied' : 'unreadable';
}

function timestamp(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

async function truePath(value, now, deadline = Infinity) {
  if (!value) return null;
  try {
    return await withDeadline(
      () => fs.promises.realpath(path.resolve(value)), { deadline, now },
    );
  } catch (error) {
    if (error.code === 'source_timeout') throw error;
    return path.resolve(value);
  }
}

// App-owned roots (workspace, projects folder, data dir) plus the real home.
// Shared with the folder scan: `appOwned` also bars the home dir itself, while
// `appOwnedOnly` covers only the roots — repositories UNDER home stay findable.
async function appOwnedRoots({ homeDir, workspaceRoot, projectsDir, dataDir, now = Date.now }, deadline) {
  const resolve = value => truePath(value, now, deadline).catch(error => {
    if (error.code !== 'source_timeout') throw error;
    return value ? path.resolve(value) : null;
  });
  const [realHome, ...roots] = await Promise.all(
    [homeDir, workspaceRoot, projectsDir, dataDir].map(resolve),
  );
  return { realHome, excludedRoots: roots.filter(Boolean) };
}

function appOwnedOnly(directory, { excludedRoots }) {
  return excludedRoots.some(root => inside(directory, root));
}

function appOwned(directory, { realHome, excludedRoots }) {
  return directory === realHome || appOwnedOnly(directory, { excludedRoots });
}


module.exports = function createProjectCandidates({
  getWorkspaces,
  getAgents,
  projects,
  homeDir,
  workspaceRoot = null,
  projectsDir = null,
  dataDir = null,
  env = process.env,
  now = Date.now,
  requestTimeoutMs = 20_000,
  gitConcurrency = 4,
  codexLimit = 500,
  resolveRepo = gitMainRepoAsync,
}) {
  if (typeof getWorkspaces !== 'function' || typeof getAgents !== 'function') {
    throw new TypeError('project candidates require live roster readers');
  }
  if (!projects || typeof projects.attachedRepos !== 'function') throw new TypeError('project registry is required');
  if (typeof homeDir !== 'string' || !homeDir) throw new TypeError('homeDir is required');

  function addSkip(skipped, source, reason, count = 1) {
    const key = `${source}\0${reason}`;
    skipped.set(key, (skipped.get(key) || 0) + count);
  }

  function workspaceEntries() {
    const entries = [];
    for (const workspace of getWorkspaces()) {
      if (typeof workspace?.workDir === 'string' && workspace.workDir) {
        entries.push({ directory: workspace.workDir, source: 'workspace' });
      }
    }
    for (const agent of getAgents()) {
      if (typeof agent?.workDir === 'string' && agent.workDir) {
        entries.push({ directory: agent.workDir, source: 'workspace' });
      }
    }
    return entries;
  }

  async function claudeActivity(folder, deadline, skipped) {
    try {
      const stat = await withDeadline(() => fs.promises.stat(folder), { deadline, now });
      return stat.mtime.toISOString();
    } catch (error) {
      if (error.code === 'source_timeout') addSkip(skipped, 'claude-code', 'timeout');
      else if (error.code !== 'ENOENT') addSkip(skipped, 'claude-code', failureReason(error.code));
      return null;
    }
  }

  async function claudeEntries(deadline, skipped) {
    const configured = getAgents()
      .filter(agent => agent?.runner === 'claude' && typeof agent.claudeHome === 'string' && agent.claudeHome)
      .map(agent => agent.claudeHome);
    const homes = [defaultClaudeHome({ env, homeDir }), ...configured];
    const seenHomes = new Set();
    const entries = [];
    for (const home of homes) {
      if (now() >= deadline) {
        addSkip(skipped, 'claude-code', 'timeout');
        break;
      }
      let canonicalHome;
      try {
        canonicalHome = await truePath(home, now, deadline);
      } catch (error) {
        addSkip(skipped, 'claude-code', 'timeout');
        break;
      }
      if (seenHomes.has(canonicalHome)) continue;
      seenHomes.add(canonicalHome);
      const root = path.join(canonicalHome, 'projects');
      let folders;
      try {
        folders = await withDeadline(
          () => fs.promises.readdir(root, { withFileTypes: true }), { deadline, now },
        );
      } catch (error) {
        if (error.code === 'source_timeout') {
          addSkip(skipped, 'claude-code', 'timeout');
          break;
        }
        if (error.code !== 'ENOENT') addSkip(skipped, 'claude-code', failureReason(error.code));
        continue;
      }
      for (const folder of folders) {
        if (!folder.isDirectory()) continue;
        if (now() >= deadline) {
          addSkip(skipped, 'claude-code', 'timeout', folders.length - folders.indexOf(folder));
          break;
        }
        const errors = [];
        let hits;
        try {
          hits = await decodeClaudeProjectDirectory(folder.name, {
            deadline,
            now,
            onError: code => errors.push(code),
          });
        } catch (error) {
          if (error.code === 'source_timeout') {
            addSkip(skipped, 'claude-code', 'timeout');
            break;
          }
          errors.push(error.code || 'UNKNOWN');
          hits = [];
        }
        for (const code of new Set(errors)) addSkip(skipped, 'claude-code', failureReason(code));
        if (hits.length === 0) continue;
        if (hits.length > 1) {
          addSkip(skipped, 'claude-code', 'unreadable');
          continue;
        }
        entries.push({
          directory: hits[0],
          source: 'claude-code',
          lastActiveAt: await claudeActivity(path.join(root, folder.name), deadline, skipped),
        });
      }
    }
    return entries;
  }

  async function codexEntries(deadline, skipped) {
    let files;
    try {
      files = await recentCodexSessionFiles(codexHome({ env, homeDir }), {
        limit: codexLimit,
        deadline,
        now,
        onError: code => addSkip(skipped, 'codex', failureReason(code)),
      });
    } catch (error) {
      addSkip(skipped, 'codex', error.code === 'source_timeout' ? 'timeout' : failureReason(error.code));
      return [];
    }
    const entries = [];
    for (const [index, file] of files.entries()) {
      if (now() >= deadline) {
        addSkip(skipped, 'codex', 'timeout', files.length - index);
        break;
      }
      try {
        const metadata = await readCodexSessionCwd(file, { deadline, now });
        if (!metadata) {
          addSkip(skipped, 'codex', 'unreadable');
          continue;
        }
        entries.push({
          directory: metadata.cwd,
          source: 'codex',
          lastActiveAt: timestamp(metadata.timestamp),
        });
      } catch (error) {
        if (error.code === 'source_timeout') {
          addSkip(skipped, 'codex', 'timeout', files.length - index);
          break;
        }
        if (error.code !== 'ENOENT') {
          addSkip(skipped, 'codex', error.code === 'first_line_too_long'
            ? 'too-long' : failureReason(error.code));
        }
      }
    }
    return entries;
  }

  async function discover(consent) {
    const skipped = new Map();
    const registered = projects.attachedRepos();
    if (registered === null) {
      addSkip(skipped, 'registry', 'machine-unreadable');
      return { consent, homeDir, candidates: [], skipped: presentSkipped(skipped) };
    }
    const attachedRepos = new Set(registered);
    const deadline = now() + requestTimeoutMs;
    const entries = workspaceEntries();
    if (consent === 'yes') {
      entries.push(...await claudeEntries(deadline, skipped));
      entries.push(...await codexEntries(deadline, skipped));
    }

    const { realHome, excludedRoots } = await appOwnedRoots(
      { homeDir, workspaceRoot, projectsDir, dataDir, now }, deadline,
    );
    const directories = new Map();
    for (const entry of entries) {
      if (now() >= deadline) {
        addSkip(skipped, 'git', 'timeout');
        continue;
      }
      let directory;
      let stat;
      try {
        directory = await withDeadline(
          () => fs.promises.realpath(path.resolve(entry.directory)), { deadline, now },
        );
        stat = await withDeadline(() => fs.promises.stat(directory), { deadline, now });
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        addSkip(skipped, entry.source,
          error.code === 'source_timeout' ? 'timeout' : failureReason(error.code));
        continue;
      }
      if (!stat.isDirectory()) {
        addSkip(skipped, entry.source, 'unreadable');
        continue;
      }
      if (appOwned(directory, { realHome, excludedRoots })) continue;
      let item = directories.get(directory);
      if (!item) {
        item = { directory, stat, entries: [] };
        directories.set(directory, item);
      }
      item.entries.push(entry);
    }

    const pending = [...directories.values()];
    const candidates = new Map();
    let next = 0;
    let gitUnavailable = false;

    async function normalize(item) {
      let repo;
      try {
        repo = await resolveRepo(item.directory, { deadline, now });
      } catch (error) {
        if (error.code === 'git_unavailable') gitUnavailable = true;
        else if (error.code === 'git_timeout') addSkip(skipped, 'git', 'timeout');
        return;
      }
      if (appOwned(repo, { realHome, excludedRoots }) || attachedRepos.has(repo)) return;
      let candidate = candidates.get(repo);
      if (!candidate) {
        candidate = { repo, name: path.basename(repo), dirs: new Set(), sources: new Set(), lastActiveAt: null };
        candidates.set(repo, candidate);
      }
      candidate.dirs.add(item.directory);
      for (const entry of item.entries) {
        candidate.sources.add(entry.source);
        const active = entry.lastActiveAt === undefined ? item.stat.mtime.toISOString() : entry.lastActiveAt;
        if (active && (!candidate.lastActiveAt || Date.parse(active) > Date.parse(candidate.lastActiveAt))) {
          candidate.lastActiveAt = active;
        }
      }
    }

    async function worker() {
      while (next < pending.length && !gitUnavailable) {
        const index = next;
        next += 1;
        await normalize(pending[index]);
      }
    }
    await Promise.all(Array.from({ length: Math.min(gitConcurrency, pending.length) }, () => worker()));
    if (gitUnavailable) {
      skipped.clear();
      addSkip(skipped, 'git', 'no-git');
      return { consent, homeDir, candidates: [], skipped: presentSkipped(skipped) };
    }

    return {
      consent,
      homeDir,
      candidates: [...candidates.values()].map(candidate => ({
        repo: candidate.repo,
        name: candidate.name,
        dirs: [...candidate.dirs].sort(),
        sources: [...candidate.sources].sort(),
        lastActiveAt: candidate.lastActiveAt,
      })).sort((left, right) => {
        const leftTime = left.lastActiveAt ? Date.parse(left.lastActiveAt) : -Infinity;
        const rightTime = right.lastActiveAt ? Date.parse(right.lastActiveAt) : -Infinity;
        return rightTime - leftTime || left.repo.localeCompare(right.repo);
      }).slice(0, 100),
      skipped: presentSkipped(skipped),
    };
  }

  function presentSkipped(skipped) {
    return [...skipped.entries()].map(([key, count]) => {
      const [source, reason] = key.split('\0');
      return { source, reason, count };
    }).sort((left, right) => (
      SOURCE_ORDER.indexOf(left.source) - SOURCE_ORDER.indexOf(right.source)
      || REASON_ORDER.indexOf(left.reason) - REASON_ORDER.indexOf(right.reason)
    ));
  }

  return { discover };
};

module.exports.appOwnedRoots = appOwnedRoots;
module.exports.appOwned = appOwned;
module.exports.appOwnedOnly = appOwnedOnly;
