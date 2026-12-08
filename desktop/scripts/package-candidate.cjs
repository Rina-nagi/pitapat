const path = require('node:path');
const { execFileSync } = require('node:child_process');

function packageCandidate(env) {
  const root = path.resolve(__dirname, '../..');
  const git = args => execFileSync('git', ['-C', root, ...args], { env, encoding: 'utf8', timeout: 30_000 }).trim();
  const head = git(['rev-parse', 'HEAD']);
  if (git(['status', '--porcelain=v1'])) throw new Error('Packaging requires a committed, clean candidate.');
  return head;
}

module.exports = packageCandidate;
