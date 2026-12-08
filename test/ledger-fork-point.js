const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');

function readForkFile(tree, file) {
  const git = args => execFileSync('git', args, { cwd: tree, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  try { git(['rev-parse', '--show-toplevel']); }
  catch { return { skip: '不在 git 仓里或 git 跑不起来，比不了合并基点' }; }
  try { git(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main']); }
  catch { return { skip: '没有 origin/main，比不了合并基点' }; }
  let base;
  try { base = git(['merge-base', 'HEAD', 'refs/remotes/origin/main']).trim(); }
  catch { return { skip: '找不到合并基点（浅克隆或历史不相交）' }; }
  const relative = file.replaceAll('\\', '/');
  if (!git(['ls-tree', '--name-only', base, '--', relative]).trim()) {
    return { skip: `合并基点 ${base.slice(0, 8)} 上还没有这份账本：${relative}` };
  }
  return { base, text: git(['show', `${base}:${relative}`]) };
}

function countEntries(entries) {
  return { 行数: entries.size, 总次数: [...entries.values()].reduce((sum, count) => sum + count, 0) };
}

function assertLedgerShrinks(t, tree, file, count) {
  const fork = readForkFile(tree, file);
  if (fork.skip) return t.skip(fork.skip);
  let before;
  try { before = count(fork.text); }
  catch (error) { throw Error(`${file} 合并基点上的账本读坏（${fork.base.slice(0, 8)}）：${error.message}`, { cause: error }); }
  const now = count(readFileSync(path.join(tree, file), 'utf8'));
  const issues = [];
  for (const [column, total] of Object.entries(now)) {
    if (total > before[column]) issues.push(`${file}「${column}」栏现在 ${total} 条，基点 ${before[column]} 条（${fork.base.slice(0, 8)}）：旧账只许删不许加；改了名字、挪了位置的，把旧的那条删掉`);
  }
  assert.deepEqual(issues, [], issues.join('\n'));
}

module.exports = { readForkFile, countEntries, assertLedgerShrinks };
