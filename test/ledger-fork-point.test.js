const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const { assertLedgerShrinks, readForkFile } = require('./ledger-fork-point');

const ledger = 'test/ledger.json';
const count = text => ({ 条数: Object.keys(JSON.parse(text)).length });

function fixture(t, initial = { a: 1, b: 1 }) {
  const { root } = temporaryRoot(t);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = entries => writeFileSync(path.join(root, ledger), `${JSON.stringify(entries, null, 2)}\n`);
  const commit = message => { git('add', '.'); git('commit', '-qm', message); return git('rev-parse', 'HEAD'); };
  git('init', '-q');
  mkdirSync(path.join(root, 'test'));
  write(initial);
  const base = commit('base');
  git('update-ref', 'refs/remotes/origin/main', base);
  git('checkout', '-qb', 'work');
  return { root, git, write, commit, base };
}

test('基点旧账：多一条红，报账本、栏、两边条数和基点提交', t => {
  const { root, write, base } = fixture(t);
  write({ a: 1, b: 1, c: 1 });
  assert.throws(() => assertLedgerShrinks(t, root, ledger, count), error => {
    assert.ok(error.message.includes(`${ledger}「条数」栏现在 3 条，基点 2 条（${base.slice(0, 8)}）：旧账只许删不许加；改了名字、挪了位置的，把旧的那条删掉`));
    return true;
  });
});

test('基点旧账：一样多过', t => {
  const { root, write, commit } = fixture(t);
  write({ a: 2, b: 1 });
  commit('change values');
  assertLedgerShrinks(t, root, ledger, count);
});

test('基点旧账：少了过，清空也过', t => {
  const { root, write } = fixture(t);
  write({ a: 1 });
  assertLedgerShrinks(t, root, ledger, count);
  write({});
  assertLedgerShrinks(t, root, ledger, count);
});

test('基点旧账：删一条换一条过，不按键冻结', t => {
  const { root, write } = fixture(t);
  write({ renamed: 1, b: 1 });
  assertLedgerShrinks(t, root, ledger, count);
});

test('基点旧账：两条分支各删不同一条，先合一条再合另一条也过', t => {
  const initial = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`item${i}`, 1]));
  const { root, git, write, commit, base } = fixture(t, initial);
  const first = { ...initial }, second = { ...initial };
  delete first.item0;
  write(first);
  const mergedFirst = commit('remove first');
  git('update-ref', 'refs/remotes/origin/main', mergedFirst);
  git('checkout', '-qb', 'other', base);
  delete second.item11;
  write(second);
  commit('remove last');
  git('merge', '--no-edit', 'refs/remotes/origin/main');
  assertLedgerShrinks(t, root, ledger, count);
  assert.equal(count(readForkFile(root, ledger).text).条数, 11);
});

test('基点旧账：HEAD 就是 origin/main 时过', t => {
  const { root, git, base } = fixture(t);
  assert.equal(git('rev-parse', 'HEAD'), base);
  assert.equal(readForkFile(root, ledger).base, base);
  assertLedgerShrinks(t, root, ledger, count);
});

test('基点旧账：没有 origin/main 只跳过比较并写原因', t => {
  const { root, git } = fixture(t);
  git('update-ref', '-d', 'refs/remotes/origin/main');
  let skipped;
  assertLedgerShrinks({ skip: reason => { skipped = reason; } }, root, ledger, count);
  assert.match(skipped, /没有 origin\/main/);
});

test('基点旧账：基点还没有账本只跳过比较并写原因', t => {
  const { root, git, commit } = fixture(t);
  git('rm', ledger);
  const base = commit('before ledger');
  git('update-ref', 'refs/remotes/origin/main', base);
  let skipped;
  assertLedgerShrinks({ skip: reason => { skipped = reason; } }, root, ledger, count);
  assert.match(skipped, /合并基点.*还没有这份账本：test\/ledger.json/);
});

test('基点旧账：基点账本读坏报红，不当成跳过', t => {
  const { root, git, commit, write } = fixture(t);
  writeFileSync(path.join(root, ledger), '{broken');
  const base = commit('broken ledger');
  git('update-ref', 'refs/remotes/origin/main', base);
  write({ a: 1 });
  assert.throws(() => assertLedgerShrinks(t, root, ledger, count), /test\/ledger.json 合并基点上的账本读坏/);
});
