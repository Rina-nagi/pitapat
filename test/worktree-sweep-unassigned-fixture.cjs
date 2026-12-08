const fs = require('node:fs');
const path = require('node:path');
const { git, rig, NOW } = require('./worktree-sweep-rig');

const DAY = 86400000;
const OLD = NOW - 3 * DAY;

function headFile(target) {
  return path.resolve(target, git(target, 'rev-parse', '--git-path', 'HEAD').trim());
}

function unassigned(t, name = 'unassigned-delivery', branch = null) {
  const r = rig(t);
  const date = new Date(OLD).toISOString();
  git(r.repo, 'commit', '--allow-empty', '-m', 'aged commit', { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date });
  git(r.repo, 'push', 'origin', 'main');
  const target = r.tree(name, branch);
  fs.utimesSync(headFile(target), OLD / 1000, OLD / 1000);
  return { ...r, target };
}

module.exports = { unassigned, headFile, DAY, OLD };
