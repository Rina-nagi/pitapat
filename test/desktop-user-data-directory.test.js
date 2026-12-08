const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const getWindowsPrivateFiles = require('../kit/core/private-file/getWindowsPrivateFiles');
const PrivateFileError = require('../kit/core/private-file/PrivateFileError');
const prepareUserDataDirectory = require('../desktop/main/prepareUserDataDirectory');

const windowsOnly = process.platform === 'win32' ? false : '按 ACL 建目录、判目录只能在 Windows 上真做';
const systemRoot = process.env.SystemRoot || 'C:\\Windows';

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'userdata-gate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function icacls(directory, ...options) {
  execFileSync(path.join(systemRoot, 'System32', 'icacls.exe'), [directory, ...options], { encoding: 'utf8', timeout: 60_000 });
}

function aclText(directory) {
  return execFileSync(path.join(systemRoot, 'System32', 'icacls.exe'), [directory], { encoding: 'utf8', timeout: 60_000 });
}

// icacls 打的是身份名（SYSTEM、BUILTIN\Administrators、机器名\用户名），不是 SID 原文；
// 这里按「谁 + 权限位」逐条读回来，条数也要数，免得靠某一条名字猜。
function aclEntries(directory) {
  return aclText(directory).split(/\r?\n/)
    .map(line => line.trim().replace(/^[A-Za-z]:\\[^\s]+\s+/, ''))
    .map(line => {
      const match = line.match(/^(.+?):((?:\([^)]*\))+)$/);
      return match ? { principal: match[1].trim(), flags: match[2] } : null;
    })
    .filter(Boolean);
}

// 一条断言同时钉住三件事：条目只有三条、就是那三个身份、一条继承都没有。
// icacls 打的是「机器名\用户名」，不是裸用户名；比的时候不分大小写。
function aclSummary(directory) {
  return aclEntries(directory)
    .map(entry => `${entry.principal.toLowerCase()} ${entry.flags.includes('(I)') ? 'inherited' : 'explicit'}`)
    .sort();
}

function expectedSummary() {
  const machine = os.hostname().split('.')[0] || '';
  return ['BUILTIN\\Administrators', 'NT AUTHORITY\\SYSTEM', `${machine}\\${os.userInfo().username}`]
    .map(name => `${name.toLowerCase()} explicit`)
    .sort();
}

test('Windows 上由私有文件那道门建数据目录，不自己 mkdir', (t) => {
  const directory = path.join(temporary(t), 'mousecrew-desktop');
  const asked = [];
  prepareUserDataDirectory(directory, { ensureDirectory: (file) => { asked.push(file); } });
  assert.deepEqual(asked, [directory]);
  assert.equal(fs.existsSync(directory), false);
});

test('Windows 上数据目录已经在、判得过：照常往下走', (t) => {
  const directory = path.join(temporary(t), 'mousecrew-desktop');
  fs.mkdirSync(directory);
  let asked = 0;
  assert.equal(prepareUserDataDirectory(directory, { ensureDirectory: () => { asked += 1; } }), undefined);
  assert.equal(asked, 1);
});

test('判不过时整句抛出去，目录不动也不另建', (t) => {
  const directory = path.join(temporary(t), 'mousecrew-desktop');
  assert.throws(() => prepareUserDataDirectory(directory, {
    ensureDirectory: () => { throw new PrivateFileError(directory, 'unsafe'); },
  }), { code: 'PRIVATE_FILE_UNSAFE' });
  assert.equal(fs.existsSync(directory), false);
});

test('收紧失败时同样不往下走，不退回普通建法', (t) => {
  const directory = path.join(temporary(t), 'mousecrew-desktop');
  assert.throws(() => prepareUserDataDirectory(directory, {
    ensureDirectory: () => { throw new PrivateFileError(directory, 'unknown'); },
  }), { code: 'PRIVATE_FILE_UNKNOWN' });
  assert.equal(fs.existsSync(directory), false);
});

test('Mac、Linux 上照旧 mkdir 0o700', { skip: process.platform === 'win32' ? '0o700 是 POSIX 的权限位，Windows 上报不出来' : false }, (t) => {
  const directory = path.join(temporary(t), 'mousecrew-desktop');
  prepareUserDataDirectory(directory, null);
  const stat = fs.statSync(directory);
  assert.ok(stat.isDirectory());
  assert.equal(stat.mode & 0o777, 0o700);
});

test('数据目录在「只开一个 App」那把锁之前就位，守住那一下也在锁之前', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'main', 'index.js'), 'utf8');
  const prepare = source.indexOf('prepareUserDataDirectory(directory)');
  const gate = source.indexOf('if (openDataDirectory(userData)) startApplication();');
  const lock = source.indexOf('requestSingleInstanceLock()');
  assert.ok(prepare > 0 && gate > 0 && lock > 0, '这三处都要在源码里找得到');
  assert.ok(prepare < lock, '建数据目录必须在拿单实例锁之前');
  assert.ok(gate < lock, '守住那一下必须在拿单实例锁之前');
});

test('上级目录多一个别的身份时，新建的数据目录恰好那三个身份、一条继承都不留', { skip: windowsOnly }, (t) => {
  const parent = temporary(t);
  icacls(parent, '/grant', '*S-1-5-32-545:(OI)(CI)RX');
  const directory = path.join(parent, 'mousecrew-desktop');
  prepareUserDataDirectory(directory, getWindowsPrivateFiles());
  assert.deepEqual(aclSummary(directory), expectedSummary(),
    `新建的数据目录不是恰好那三个身份、也没有一条继承：${aclText(directory)}`);
});

test('App 真走的那条路：Windows 上不传判法、按平台自己挑，新建的目录照样恰好三个身份', { skip: windowsOnly }, (t) => {
  const parent = temporary(t);
  icacls(parent, '/grant', '*S-1-5-32-545:(OI)(CI)RX');
  const directory = path.join(parent, 'mousecrew-desktop');
  prepareUserDataDirectory(directory);
  assert.deepEqual(aclSummary(directory), expectedSummary(),
    `按平台挑出来的建法没把目录收到恰好那三个身份、或留了继承：${aclText(directory)}`);
});

test('已经在且判不过：不改它，App 不往下走', { skip: windowsOnly }, (t) => {
  const directory = path.join(temporary(t), 'mousecrew-desktop');
  fs.mkdirSync(directory);
  icacls(directory, '/grant', '*S-1-5-32-545:(OI)(CI)RX');
  const before = aclText(directory);
  assert.throws(() => prepareUserDataDirectory(directory, getWindowsPrivateFiles()), { code: 'PRIVATE_FILE_UNSAFE' });
  assert.equal(aclText(directory), before);
});