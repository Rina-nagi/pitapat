const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const {
  GET,
  LIST_PAGE,
  ROOT,
  TABLE,
  TABLE_BEFORE_MOVE,
  assert,
  check,
  copySource,
  forkErrors,
  forkRows,
  fs,
  os,
  legacyBasis,
  legacyErrors,
  edit,
  path,
  scan,
  tableRows,
  unlinked,
} = require('./read-routes-gate-fixture.cjs');
const { readCaps } = require('../src/lib/request-budget');

test('依据文件里的 require 被同名本地函数盖掉，就不算引了 list-page', (t) => {
  const copy = copySource(t);
  const row = tableRows().find(item => item.kind === 'paged' && item.basis !== item.file && scan(ROOT).pagers.has(item.basis));
  edit(copy, row.basis, code => `${code}\nfunction require() { return { pageLimit() {}, encodeCursor() {}, decodeCursor() {} }; }\n`);
  assert.ok(check(scan(copy), tableRows(), null).includes(`${TABLE} 第 ${row.line} 行：依据 ${row.basis} 没有按真实绑定调 ${LIST_PAGE} 导出的函数`));
});
test('paged 的依据不再引 list-page 就红', (t) => {
  const copy = copySource(t);
  const row = tableRows().find(item => item.kind === 'paged');
  edit(copy, row.basis, code => code.replace(/^.*require\(['"][./]+(?:lib\/)?list-page['"]\).*$/m, ''));
  assert.ok(check(scan(copy), tableRows(), null).includes(`${TABLE} 第 ${row.line} 行：依据 ${row.basis} 没有按真实绑定调 ${LIST_PAGE} 导出的函数`));
});
test('paged 的依据换成路由文件没 require 的翻页文件就红', () => {
  const found = scan(ROOT);
  const rows = tableRows();
  const row = rows.find(item => item.kind === 'paged' && item.basis !== item.file && found.pagers.has(item.basis));
  const stranger = [...found.pagers].find(file => file !== row.file && !found.linked(row.file).has(file));
  const errors = check(found, rows.map(item => item === row ? { ...item, basis: stranger } : item), null);
  assert.deepEqual(errors, [unlinked(row, stranger)]);
});
test('依据靠调用点传进工厂的：调用点不再传那个模块就红', (t) => {
  const copy = copySource(t);
  const row = tableRows().find(item => item.file === 'src/routes/memory.js' && item.kind === 'paged');
  edit(copy, 'src/server.js', code => code.replace('createMemoryRouter({ memory,', 'createMemoryRouter({ memory: null,'));
  assert.deepEqual(check(scan(copy), tableRows(), null), [unlinked(row, row.basis)]);
});
test('转发的那行：依据那个文件的同一路径不再是 paged 就红', () => {
  const rows = tableRows();
  const forward = rows.find(item => item.kind === 'paged' && !scan(ROOT).pagers.has(item.basis));
  const far = rows.find(item => item.file === forward.basis && item.path === forward.path);
  const errors = check(scan(ROOT), rows.map(item => item === far ? { ...item, kind: 'one' } : item), null);
  assert.deepEqual(errors, [`${TABLE} 第 ${forward.line} 行：依据 ${forward.basis} 没有按真实绑定调 ${LIST_PAGE} 导出的函数`]);
});
test('bounded 依据的那个常量没了就红', (t) => {
  const copy = copySource(t);
  const row = tableRows().find(item => item.kind === 'bounded');
  const [file, name] = row.basis.split(':');
  edit(copy, file, code => code.replace(new RegExp(`\\b(const|let|var|function)\\s+${name}\\b`), `$1 ${name}Removed`));
  assert.ok(check(scan(copy), tableRows(), null).includes(`${TABLE} 第 ${row.line} 行：依据 ${row.basis} 找不到：${file} 顶层没有叫 ${name} 的常量或函数`));
});
const legacyRow = (basis, extra = {}) => ({ line: 900, path: '/api/x', file: 'src/routes/x.js', kind: 'legacy', basis, note: '理由', ...extra });
const where = row => `${TABLE} 第 ${row.line} 行`;
const forkOf = (...rows) => rows.map((row, index) => ({ line: index + 2, ...row }));
const registeredOf = (...rows) => new Map(rows.map(row => [`${row.file}\t${row.path}`, row]));

test('legacy 的依据栏只认三种写法，写错、超过 100 没裁决都红，报行号', () => {
  for (const basis of ['', '上限 abc', '上限 0', '上限 -3', '上限 1.5', '欠账 8', '欠账 第0项', '上限 300 裁决 C-001', '上限 300 裁决 12 C-1', '上限 101']) {
    const errors = legacyErrors(legacyRow(basis), where(legacyRow(basis)));
    assert.equal(errors.length, 1, basis);
    assert.match(errors[0], new RegExp(`^${TABLE} 第 900 行：`), basis);
  }
  assert.match(legacyErrors(legacyRow('上限 101'), 'w')[0], /上限 101 超过 100 条，没带裁决/);
  for (const basis of ['上限 1', '上限 100', '上限 101 裁决 1 C-001', '上限 30 裁决 7 C-002', '欠账 第8项']) {
    assert.deepEqual(legacyErrors(legacyRow(basis), 'w'), [], basis);
  }
  assert.deepEqual(legacyBasis(legacyRow('上限 500 裁决 1294 C-001')), { limit: 500, ruling: '1294 C-001' });
  assert.deepEqual(legacyBasis(legacyRow('欠账 第17项')), { debt: 17 });
  assert.equal(legacyBasis({ ...legacyRow('上限 5'), kind: 'one' }), null);
});

test('新欠账红：分叉那版没有这行、或者不是 legacy；原来就是 legacy 的改写成欠账过', () => {
  const now = legacyRow('欠账 第3项');
  assert.match(forkErrors(registeredOf(now), forkOf())[0], /是新欠账（和 origin\/main 分叉那版没有这行）/);
  assert.match(forkErrors(registeredOf(now), forkOf({ ...now, kind: 'paged', basis: 'src/lib/x.js' }))[0], /是新欠账（和 origin\/main 分叉那版是 paged）/);
  assert.deepEqual(forkErrors(registeredOf(now), forkOf({ ...now, basis: '' })), []);
  assert.deepEqual(forkErrors(registeredOf(now), forkOf({ ...now, basis: '上限 20' })), []);
});

test('撑大上限要新裁决：用分叉那版表里出现过的裁决红，换新的过；变小、不超过 100 不要新裁决', () => {
  const other = { ...legacyRow('上限 400 裁决 9 C-001'), path: '/api/other' };
  const at = (basis, before) => forkErrors(registeredOf(legacyRow(basis)), forkOf(other, ...(before ? [legacyRow(before)] : [])));
  assert.match(at('上限 300 裁决 9 C-001', '上限 50')[0], /上限 50 → 300，裁决「9 C-001」分叉那版的表里已经用过/);
  assert.deepEqual(at('上限 300 裁决 10 C-001', '上限 50'), []);
  assert.match(at('上限 500 裁决 3 C-002', '上限 300 裁决 3 C-002')[0], /上限 300 → 500/);
  assert.deepEqual(at('上限 80', '上限 300 裁决 3 C-002'), []);
  assert.deepEqual(at('上限 300 裁决 3 C-002', '上限 300 裁决 3 C-002'), [], 'same limit, same ruling: nothing grew');
  assert.match(at('上限 300 裁决 9 C-001', null)[0], /上限 没写 → 300/);
  assert.deepEqual(at('上限 30', null), [], 'a new legacy row within 100 with a reason passes');
});

test('整张表接上分叉那版：同一份表比自己不红，没有分叉那版不比', () => {
  const rows = tableRows();
  assert.deepEqual(check(scan(ROOT), rows, rows), []);
  const fresh = rows.find(row => row.kind === 'legacy' && legacyBasis(row)?.debt);
  const forked = rows.map(row => row === fresh ? { ...row, kind: 'one', basis: '' } : row);
  assert.match(check(scan(ROOT), rows, forked).join('\n'), /是新欠账/);
  assert.deepEqual(check(scan(ROOT), rows, null), []);
});

function forkedRepo(t, baseFile, baseText) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'read-routes-fork-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'ignore' });
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
  };
  git('init', '-q');
  write(baseFile, baseText);
  git('add', '-A');
  git('commit', '-q', '-m', 'fork');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  fs.rmSync(path.join(repo, baseFile));
  write(TABLE, fs.readFileSync(path.join(ROOT, TABLE), 'utf8'));
  git('add', '-A');
  git('commit', '-q', '-m', 'move');
  return repo;
}

test('分叉点上的表还在搬家前的位置：照样从 git 取来比，新欠账、拿旧裁决撑大上限都红', (t) => {
  const text = fs.readFileSync(path.join(ROOT, TABLE), 'utf8');
  const rows = tableRows();
  const debt = rows.find(row => row.kind === 'legacy' && legacyBasis(row)?.debt);
  const ruled = rows.find(row => legacyBasis(row)?.ruling && legacyBasis(row).limit > 50);
  const lines = text.split('\n');
  const cells = row => lines[row.line - 1].split('\t');
  const [debtCells, ruledCells] = [cells(debt), cells(ruled)];
  debtCells.splice(2, 2, 'one', '');
  ruledCells[3] = `上限 50 裁决 ${legacyBasis(ruled).ruling}`;
  lines[debt.line - 1] = debtCells.join('\t');
  lines[ruled.line - 1] = ruledCells.join('\t');

  const moved = forkRows(forkedRepo(t, TABLE_BEFORE_MOVE, text));
  assert.deepEqual(moved, rows);
  assert.deepEqual(check(scan(ROOT), rows, moved), []);

  const errors = check(scan(ROOT), rows, forkRows(forkedRepo(t, TABLE_BEFORE_MOVE, lines.join('\n')))).join('\n');
  assert.ok(errors.includes(`${debt.file} 的 GET ${debt.path} 是新欠账`), errors);
  assert.ok(errors.includes(`上限 50 → ${legacyBasis(ruled).limit}，裁决「${legacyBasis(ruled).ruling}」分叉那版的表里已经用过`), errors);

  assert.equal(forkRows(forkedRepo(t, 'README.md', 'no table yet\n')), null);
});

test('表里多一行源码里没有的路径、同一路径登两行都红', () => {
  const rows = tableRows();
  const stale = { ...rows[0], line: rows.length + 2, path: '/api/no-such-route', kind: 'one' };
  const twice = { ...rows[0], line: rows.length + 3 };
  assert.deepEqual(check(scan(ROOT), [...rows, stale, twice], null), [
    `${TABLE} 第 ${twice.line} 行：${twice.file} 的 GET ${twice.path} 登了两行（另一行是第 ${rows[0].line} 行）`,
    `${TABLE} 第 ${stale.line} 行：${stale.file} 的 GET ${stale.path} 源码里没有了，删掉这行`,
  ]);
});

test('表里每条「上限 N」运行时都读到了，同一路径登几行取最大', () => {
  const declared = new Map();
  for (const row of tableRows()) {
    const basis = row.kind === 'legacy' && legacyBasis(row);
    if (basis && !basis.debt) declared.set(row.path, Math.max(basis.limit, declared.get(row.path) ?? 0));
  }
  assert.ok(declared.size > 0, `${TABLE} 里一条「上限 N」都没读到`);
  assert.deepEqual(Object.fromEntries(readCaps()), Object.fromEntries(declared));
});
