'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { git, rig } = require('./worktree-sweep-rig');

const head = target => git(target, 'rev-parse', 'HEAD').trim();
const record = (r, target, sha = head(target)) => fs.appendFileSync(r.sweep.recoveryFile, JSON.stringify({ path: target, head: sha }) + '\n');
const strip = (target, names = ['anchor', 'desktop/anchor']) => { for (const name of names) fs.rmSync(path.join(target, name)); };
const registered = (r, target) => git(r.repo, 'worktree', 'list', '--porcelain').includes(`worktree ${target.split(path.sep).join('/')}\n`);
function spyGit(r) {
  const calls = []; const realGit = r.sweep.git.bind(r.sweep);
  r.sweep.git = async (repo, ...args) => { calls.push(args); return realGit(repo, ...args); };
  return calls;
}


module.exports = { head, record, strip, registered, spyGit };
