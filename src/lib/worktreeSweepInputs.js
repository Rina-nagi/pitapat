const fs = require('node:fs');
const path = require('node:path');
const runCommand = require('./run-command');
const BoardMoveLedger = require('./BoardMoveLedger');

function worktreeSweepInputs({ projects, store, dataDir, cwdCommand = process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof' }) {
  return {
    movedOrders: ids => BoardMoveLedger.movedOrders(store, ids),
    movedPrefixes: () => BoardMoveLedger.movedPrefixes(store),
    repos() {
      let extra = [];
      try {
        const value = JSON.parse(fs.readFileSync(path.join(dataDir, 'worktree-sweep.json'), 'utf8'));
        if (!Array.isArray(value.repos) || value.repos.some(repo => typeof repo !== 'string' || !path.isAbsolute(repo))) {
          throw new Error('repos 必须是绝对路径数组');
        }
        extra = value.repos;
      } catch (error) {
        if (error.code !== 'ENOENT') throw new Error('工作树仓登记读不懂');
      }
      return [...new Set([...(projects.attachedRepos() || []), ...extra])];
    },
    async activeDirectories() {
      let stdout;
      try {
        ({ stdout } = await runCommand(cwdCommand, ['-nP', '-d', 'cwd', '-Fn'], {
          timeout: 10000, maxBuffer: 8 * 1024 * 1024,
        }));
      } catch {
        throw new Error('读不出此刻在用的目录，这一趟不删');
      }
      const directories = stdout.split('\n').filter(line => line.startsWith('n/')).map(line => line.slice(1));
      if (!directories.length) throw new Error('读不出此刻在用的目录，这一趟不删');
      return directories;
    },
  };
}

module.exports = worktreeSweepInputs;
