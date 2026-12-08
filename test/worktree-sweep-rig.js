const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const WorktreeSweep = require('../src/lib/WorktreeSweep');

const NOW = Date.parse('2026-11-10T00:00:00Z');
const DAY = 86400000;
function git(repo, ...args) {
  const dates = typeof args.at(-1) === 'object' ? args.pop() : {};
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'en_US.UTF-8',
      GIT_AUTHOR_NAME: 'mousecrew', GIT_COMMITTER_NAME: 'mousecrew',
      GIT_AUTHOR_EMAIL: 'sample@example.invalid',
      GIT_COMMITTER_EMAIL: 'sample@example.invalid', ...dates } });
}
function rig(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-sweep-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const remote = path.join(root, 'remote');
  fs.mkdirSync(repo); fs.mkdirSync(remote);
  git(remote, 'init', '--bare'); git(repo, 'init', '-b', 'main');
  fs.mkdirSync(path.join(repo, 'desktop'));
  fs.writeFileSync(path.join(repo, 'desktop', 'anchor'), 'tracked');
  fs.writeFileSync(path.join(repo, 'anchor'), 'tracked');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-m', 'initial');
  git(repo, 'remote', 'add', 'origin', remote); git(repo, 'push', 'origin', 'main');
  const orders = [];
  const logs = [];
  // orders(ids) answers only what was asked, like the batched ids read the App
  // does now; prefixes come from the project list, which the orders stand in for.
  const normalizeId = (id) => {
    const match = /^([A-Za-z]+)-(\d+)$/.exec(id);
    return match ? `${match[1].toUpperCase()}-${String(parseInt(match[2], 10)).padStart(3, '0')}` : null;
  };
  const sweep = new WorktreeSweep({ repos: () => [repo],
    orders: async (ids) => {
      if (!Array.isArray(ids)) throw new Error('orders must be read by ids');
      const wanted = new Set(ids);
      return orders.filter(row => wanted.has(normalizeId(row.id)));
    },
    prefixes: async () => [...new Set(orders.map(row => normalizeId(row.id)?.split('-')[0]).filter(Boolean))],
    activeDirectories: async () => [root], dataDir: root, now: () => NOW,
    logbook: { append: entry => logs.push(entry) } });
  function order(id = 'APP-001', status = 'closed', age = 25) {
    const row = { id, status, completed_at: null, updated_at: new Date(NOW - age * 3600000).toISOString().slice(0, 19).replace('T', ' ') };
    orders.push(row); return row;
  }
  function tree(name = 'app-001-delivery', branch = null) {
    const target = path.join(root, name);
    git(repo, 'worktree', 'add', ...(branch ? ['-b', branch] : ['--detach']), target, 'HEAD');
    return target;
  }
  const row = async target => (await sweep.preview()).rows.find(item => item.path === target);
  return { root, repo, remote, orders, logs, sweep, order, tree, row };
}


module.exports = { git, rig, NOW };
