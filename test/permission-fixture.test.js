const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const WindowsAclFixture = require('./fixtures/private-file/WindowsAclFixture.cjs');
const perms = require('./permission-fixture');
const { skipOnWindows } = require('./posix-only');

function temporaryTree(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('Windows ACL fixture reads, denies and clears a file beyond MAX_PATH', {
  skip: process.platform !== 'win32' && 'Only Windows uses the ACL fixture and the MAX_PATH boundary',
}, t => {
  const root = temporaryTree(t);
  const acl = new WindowsAclFixture();
  const short = path.join(root, 'short.txt');
  fs.writeFileSync(short, 'short');
  t.diagnostic('short ACL snapshot: ' + JSON.stringify(acl.read(short)));
  let directory = root;
  while (directory.length < 280) directory = path.join(directory, 'long-path-component'.repeat(3));
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'permission.txt');
  fs.writeFileSync(file, 'long');
  assert.ok(file.length > 260, `path length: ${file.length}`);
  t.diagnostic(`long ACL path length: ${file.length}`);
  const before = acl.read(file);
  try {
    acl.deny(file, 'RD');
    const denied = acl.read(file);
    assert.ok(denied.rules.some(rule => rule.sid === before.currentSid && rule.type === 'Deny' && (rule.mask & 1) !== 0));
  } finally {
    acl.clearDenial(file);
  }
  assert.deepEqual(acl.read(file), before);
  acl.protectFile(file);
  assert.equal(acl.read(file).protected, true);
  acl.grantRead(file, 'S-1-5-32-545');
  assert.ok(acl.read(file).rules.some(rule => rule.sid === 'S-1-5-32-545' && rule.type === 'Allow' && (rule.mask & 1) !== 0));
});

test('a denial that fails halfway through revokes the ones already applied', t => {
  const root = temporaryTree(t);
  fs.mkdirSync(path.join(root, 'inner'));
  fs.writeFileSync(path.join(root, 'inner', 'deep.txt'), 'deep');
  fs.writeFileSync(path.join(root, 'keep.jsonl'), 'keep');

  const applied = [];
  const cleared = [];
  let denies = 0;
  t.mock.method(WindowsAclFixture.prototype, 'deny', (file, rights) => {
    denies += 1;
    if (denies === 3) throw new Error('icacls failed on purpose');
    applied.push([file, rights]);
  });
  t.mock.method(WindowsAclFixture.prototype, 'clearDenial', file => cleared.push(file));

  assert.throws(() => perms.deny(root, 0o500), /icacls failed on purpose/);
  assert.equal(applied.length, 2, '根目录和第一个子项设上了');
  assert.deepEqual(cleared, applied.map(([file]) => file).reverse(), '设上的按相反顺序逐个撤');
});

test('a linked subdirectory keeps the directory rights a real one gets', t => {
  const root = temporaryTree(t);
  const real = path.join(root, 'real');
  fs.mkdirSync(real);
  fs.symlinkSync(real, path.join(root, 'link'), 'junction');

  const applied = new Map();
  t.mock.method(WindowsAclFixture.prototype, 'deny', (file, rights) => applied.set(path.basename(file), rights));
  perms.deny(root, 0o111);

  assert.equal(applied.get('link'), 'RD,X', '链接子项按「跟进链接以后是什么」给权限位，不因为不往下走就当成文件');
  assert.equal(applied.get('real'), 'RD,X', '真目录照旧');
});

test('a write denial on a directory still allows reading and listing inside',
  { skip: process.getuid?.() === 0 ? 'root 不受目录权限约束' : false }, t => {
  const root = temporaryTree(t);
  const keep = path.join(root, 'keep.txt');
  const inner = path.join(root, 'inner');
  fs.writeFileSync(keep, 'keep');
  fs.mkdirSync(inner);
  fs.writeFileSync(path.join(inner, 'deep.txt'), 'deep');

  perms.restricting(root, 0o500, 0o700, () => {
    assert.equal(fs.readFileSync(keep, 'utf8'), 'keep', '子项里的文件读得出来');
    assert.deepEqual(fs.readdirSync(inner), ['deep.txt'], '子目录列得出来');
    assert.equal(fs.readFileSync(path.join(inner, 'deep.txt'), 'utf8'), 'deep', '子目录里的文件也读得出来');
    assert.throws(() => fs.writeFileSync(path.join(root, 'new.txt'), 'x'), { code: perms.errno('EACCES') }, '目录里新建不了文件');
    assert.throws(() => fs.rmSync(keep), { code: perms.errno('EACCES') }, '子项里的文件删不掉');
    assert.throws(() => fs.rmSync(inner, { recursive: true }), { code: perms.errno('EACCES') }, '子目录也删不掉');
  });

  fs.writeFileSync(path.join(root, 'new.txt'), 'x');
  fs.rmSync(keep);
  fs.rmSync(inner, { recursive: true });
  assert.deepEqual(fs.readdirSync(root).sort(), ['new.txt'], '出来以后三样都动得了');
});

test('a read denial on a directory covers the files inside it',
  { skip: process.platform === 'win32' ? false : '这条守的是 Windows 上拒读要连后代（默认开着绕过遍历检查，拿到完整路径就能开）：夹具在 Windows 上落 RD,X / RD；POSIX 那一支走 chmod，而 POSIX 上目录 0o111 只是列不出、里面的文件照样打得开，测不到同一件事' }, t => {
  const root = temporaryTree(t);
  const inner = path.join(root, 'inner');
  fs.mkdirSync(inner);
  const deep = path.join(inner, 'deep.txt');
  fs.writeFileSync(deep, 'deep');

  perms.restricting(root, 0o111, 0o700, () => {
    assert.throws(() => fs.readFileSync(deep), { code: perms.errno('EACCES') }, '按完整路径也打不开');
  });
  assert.equal(fs.readFileSync(deep, 'utf8'), 'deep', '恢复以后打得开');
});

test('a read denial entered through a directory link is restored inside it too',
  { skip: process.platform === 'win32' ? false : '这条守的是 Windows 上「入口自己就是目录链接」：夹具在 Windows 上按 stat 认入口、会连链接目标里的项一起拒；POSIX 那一支走 chmod，没有这套认法' }, t => {
  const root = temporaryTree(t);
  const real = path.join(root, 'real');
  fs.mkdirSync(real);
  const deep = path.join(real, 'deep.txt');
  fs.writeFileSync(deep, 'deep');
  const entry = path.join(root, 'entry');
  fs.symlinkSync(real, entry, 'junction');

  perms.restricting(entry, 0o111, 0o700, () => {
    assert.throws(() => fs.readFileSync(path.join(entry, 'deep.txt')), { code: perms.errno('EACCES') }, '按链接的完整路径打不开');
  });
  assert.equal(fs.readFileSync(path.join(entry, 'deep.txt'), 'utf8'), 'deep', '撤的时候入口要跟进去，链接目标里那个文件的拒绝才撤得掉');
});

test('restricting restores the mode the call site asked for, on both endings',
  { skip: skipOnWindows('这条测的是 POSIX 恢复的 mode 参数，Windows 那一支走拒绝、不改 mode') }, t => {
  const root = temporaryTree(t);
  const normal = path.join(root, 'normal.txt');
  const failing = path.join(root, 'failing.txt');
  fs.writeFileSync(normal, 'x');
  fs.writeFileSync(failing, 'x');

  perms.restricting(normal, 0o000, 0o600, () => {
    assert.equal(fs.statSync(normal).mode & 0o777, 0o000);
  });
  assert.equal(fs.statSync(normal).mode & 0o777, 0o600, '0o600 是调用点给的数，不是建文件时的 0o644');

  assert.throws(() => perms.restricting(failing, 0o000, 0o600, () => {
    throw new Error('body failed on purpose');
  }), /body failed on purpose/);
  assert.equal(fs.statSync(failing).mode & 0o777, 0o600, 'body 抛错也照撤');
});