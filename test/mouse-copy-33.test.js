'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const Receiver = require('../src/lib/mouse-copy-receiver');

function member(t) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mouse-copy-reserve-')));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'workspaces'), rosterFile = path.join(temp, 'roster.json');
  fs.mkdirSync(root);
  fs.writeFileSync(rosterFile, '[]');
  const spaces = () => JSON.parse(fs.readFileSync(rosterFile, 'utf8'));
  const open = (workspaceRoot = root) => new Receiver({ config: { dbPath: path.join(temp, 'member.db'), workspaceRoot },
    rosterStore: { roster: [], workspaces: spaces(),
      commitRoster(_agents, next) { fs.writeFileSync(rosterFile, JSON.stringify(next)); this.workspaces = next; } },
    manager: {}, say() {}, validateConfig: () => ({ errors: [] }),
    homeFilesSync: { copySync: async () => ({ total: 0, issues: [] }) } });
  const register = (id, workDir) => fs.writeFileSync(rosterFile, JSON.stringify([...spaces(),
    { id, displayName: id, workDir, homeIdentity: { id: `${id}-mouse`, aliases: [] } }]));
  return { temp, root, open, spaces, register, dir: name => path.join(root, name) };
}

const signal = () => ({ signal: new AbortController().signal });
const request = (workspaceId, mouse) => ({ workspaceId, displayName: workspaceId,
  homeIdentity: { id: mouse, aliases: [] }, companion: false, conversationRelay: null });
const A = request('copy-a', 'mouse-m');

async function interruptedBeforeDirectory(m) {
  fs.mkdirSync(m.dir('mouse-m'));
  fs.writeFileSync(path.join(m.dir('mouse-m'), 'README.txt'), 'already here');
  const first = m.open();
  first.creator.resumeEmptyDirectory = () => { throw new Error('interrupted before directory'); };
  await assert.rejects(first.create(A, signal()), /interrupted before directory/);
  assert.equal(m.open().state.readCreation(A.workspaceId).directory, m.dir('mouse-m-2'));
  assert.equal(fs.existsSync(m.dir('mouse-m-2')), false);
}

async function retried(m) {
  return m.open().create(A, signal()).catch(error => ({ error: error.message }));
}

function landed(m, name) {
  const row = m.spaces().find(space => space.id === A.workspaceId);
  assert.equal(row?.workDir, m.dir(name));
  assert.equal(m.open().state.readCreation(A.workspaceId), null);
}

test('预留的文件夹被另一笔新建占走：同笔重发换一个新名字建成，别人那份不动', async t => {
  const m = member(t);
  await interruptedBeforeDirectory(m);
  const other = await m.open().create(request('copy-b', 'mouse-m-2'), signal());
  assert.equal(other.workspaceId, 'copy-b');
  const otherFiles = fs.readdirSync(m.dir('mouse-m-2'));
  const retry = await retried(m);
  assert.equal(retry.workspaceId, A.workspaceId, JSON.stringify(retry));
  landed(m, 'mouse-m-3');
  assert.equal(m.spaces().find(space => space.id === 'copy-b').workDir, m.dir('mouse-m-2'));
  assert.deepEqual(fs.readdirSync(m.dir('mouse-m-2')), otherFiles);
});

test('预留的文件夹空着、但已被别的工作区登记：同笔重发换新名字', async t => {
  const m = member(t);
  await interruptedBeforeDirectory(m);
  fs.mkdirSync(m.dir('mouse-m-2'));
  m.register('elsewhere', m.dir('mouse-m-2'));
  const retry = await retried(m);
  assert.equal(retry.workspaceId, A.workspaceId, JSON.stringify(retry));
  landed(m, 'mouse-m-3');
  assert.deepEqual(fs.readdirSync(m.dir('mouse-m-2')), []);
});

test('预留的文件夹没登记、但已经有东西：同笔重发换新名字，那份文件不碰', async t => {
  const m = member(t);
  await interruptedBeforeDirectory(m);
  fs.mkdirSync(m.dir('mouse-m-2'));
  fs.writeFileSync(path.join(m.dir('mouse-m-2'), 'notes.txt'), 'someone else');
  const retry = await retried(m);
  assert.equal(retry.workspaceId, A.workspaceId, JSON.stringify(retry));
  landed(m, 'mouse-m-3');
  assert.deepEqual(fs.readdirSync(m.dir('mouse-m-2')), ['notes.txt']);
  assert.equal(fs.readFileSync(path.join(m.dir('mouse-m-2'), 'notes.txt'), 'utf8'), 'someone else');
});

test('换了新名字后又断在登记前：再重来落回这个新名字，不出第三个', async t => {
  const m = member(t);
  await interruptedBeforeDirectory(m);
  fs.mkdirSync(m.dir('mouse-m-2'));
  m.register('elsewhere', m.dir('mouse-m-2'));
  const second = m.open();
  second.creator.commitEmpty = () => { throw new Error('interrupted before roster'); };
  await assert.rejects(second.create(A, signal()), /interrupted before roster/);
  assert.deepEqual(fs.readdirSync(m.dir('mouse-m-3')), []);
  const retry = await retried(m);
  assert.equal(retry.workspaceId, A.workspaceId, JSON.stringify(retry));
  landed(m, 'mouse-m-3');
  assert.equal(fs.existsSync(m.dir('mouse-m-4')), false);
});

test('断了以后工作区根换了：记录里的文件夹落在旧根，同笔重发在新根下建成', async t => {
  const m = member(t);
  await interruptedBeforeDirectory(m);
  const moved = path.join(m.temp, 'moved-workspaces');
  fs.mkdirSync(moved);
  const retry = await m.open(moved).create(A, signal()).catch(error => ({ error: error.message }));
  assert.equal(retry.workspaceId, A.workspaceId, JSON.stringify(retry));
  assert.equal(m.spaces().find(space => space.id === A.workspaceId)?.workDir, path.join(moved, 'mouse-m'));
  assert.equal(m.open(moved).state.readCreation(A.workspaceId), null);
  assert.equal(fs.existsSync(m.dir('mouse-m-2')), false);
});

test('预留的文件夹被别的工作区登记后又被挪走：同笔重发换新名字，不替别人重建那个文件夹', async t => {
  const m = member(t);
  await interruptedBeforeDirectory(m);
  m.register('elsewhere', m.dir('mouse-m-2'));
  const retry = await retried(m);
  assert.equal(retry.workspaceId, A.workspaceId, JSON.stringify(retry));
  landed(m, 'mouse-m-3');
  assert.equal(fs.existsSync(m.dir('mouse-m-2')), false);
});

test('头一次挑名字时跳过已登记、但文件夹不在了的名字，不替别人建出来', async t => {
  const m = member(t);
  fs.mkdirSync(m.dir('mouse-m'));
  fs.writeFileSync(path.join(m.dir('mouse-m'), 'README.txt'), 'already here');
  m.register('elsewhere', m.dir('mouse-m-2'));
  const created = await m.open().create(A, signal()).catch(error => ({ error: error.message }));
  assert.equal(created.workspaceId, A.workspaceId, JSON.stringify(created));
  landed(m, 'mouse-m-3');
  assert.equal(fs.existsSync(m.dir('mouse-m-2')), false);
});

function caseInsensitive(m) {
  fs.mkdirSync(m.dir('Case-Probe'));
  try { return fs.existsSync(m.dir('case-probe')); }
  finally { fs.rmdirSync(m.dir('Case-Probe')); }
}

function leftovers(m) {
  return fs.readdirSync(m.root).filter(name => name.startsWith('.mousecrew-probe-'));
}

test('预留的名字和别人登记的只差大小写、那个文件夹又不在：照这块盘认不认大小写决定换不换名字', async t => {
  const m = member(t);
  await interruptedBeforeDirectory(m);
  m.register('elsewhere', m.dir('Mouse-M-2'));
  const folded = caseInsensitive(m);
  const retry = await retried(m);
  assert.equal(retry.workspaceId, A.workspaceId, JSON.stringify(retry));
  landed(m, folded ? 'mouse-m-3' : 'mouse-m-2');
  assert.deepEqual(fs.readdirSync(m.root).filter(name => name.toLowerCase() === 'mouse-m-2'), folded ? [] : ['mouse-m-2']);
  assert.deepEqual(leftovers(m), []);
});

test('预留的名字和别人登记的只差大小写、那个文件夹还在且空着：不分大小写的盘上不拿来用', async t => {
  const m = member(t);
  await interruptedBeforeDirectory(m);
  fs.mkdirSync(m.dir('Mouse-M-2'));
  m.register('elsewhere', m.dir('Mouse-M-2'));
  const folded = caseInsensitive(m);
  const retry = await retried(m);
  assert.equal(retry.workspaceId, A.workspaceId, JSON.stringify(retry));
  landed(m, folded ? 'mouse-m-3' : 'mouse-m-2');
  assert.deepEqual(fs.readdirSync(m.dir('Mouse-M-2')), []);
});

test('头一次挑名字：别人登记的名字只差大小写、文件夹不在，照这块盘认不认大小写决定跳不跳过', async t => {
  const m = member(t);
  m.register('elsewhere', m.dir('MOUSE-M'));
  const folded = caseInsensitive(m);
  const created = await m.open().create(A, signal()).catch(error => ({ error: error.message }));
  assert.equal(created.workspaceId, A.workspaceId, JSON.stringify(created));
  landed(m, folded ? 'mouse-m-2' : 'mouse-m');
  assert.deepEqual(leftovers(m), []);
});

test('同一个根下有个名字很长、文件夹又不在的登记：新建照常挑名建成，不被探针的名字长度卡住', async t => {
  const m = member(t);
  m.register('elsewhere', m.dir('w'.repeat(240)));
  const created = await m.open().create(A, signal()).catch(error => ({ error: error.message }));
  assert.equal(created.workspaceId, A.workspaceId, JSON.stringify(created));
  landed(m, 'mouse-m');
  assert.deepEqual(leftovers(m), []);
});

test('登记的名字探针建不出来、文字也和候选不一样：当成别处，新建照常建成', async t => {
  const m = member(t);
  m.register('elsewhere', m.dir('w'.repeat(300)));
  const created = await m.open().create(A, signal()).catch(error => ({ error: error.message }));
  assert.equal(created.workspaceId, A.workspaceId, JSON.stringify(created));
  landed(m, 'mouse-m');
  assert.deepEqual(leftovers(m), []);
});

function probeChildFails(t, code) {
  const original = fs.mkdirSync;
  t.mock.method(fs, 'mkdirSync', (target, ...rest) => {
    if (path.basename(path.dirname(String(target))).startsWith('.mousecrew-probe-')) {
      throw Object.assign(new Error(`${code}: probe child`), { code });
    }
    return original.call(fs, target, ...rest);
  });
}

test('探针建不出来、但文字只差大小写：从严当成撞名，换一个名字建', async t => {
  const m = member(t);
  m.register('elsewhere', m.dir('MOUSE-M'));
  probeChildFails(t, 'ENAMETOOLONG');
  const created = await m.open().create(A, signal()).catch(error => ({ error: error.message }));
  assert.equal(created.workspaceId, A.workspaceId, JSON.stringify(created));
  landed(m, 'mouse-m-2');
  assert.deepEqual(leftovers(m), []);
});

test('探针在里面建名字时撞上别的错：照旧报出来，不当成不同，也不留探针', async t => {
  const m = member(t);
  m.register('elsewhere', m.dir('MOUSE-M'));
  probeChildFails(t, 'EACCES');
  await assert.rejects(m.open().create(A, signal()), /EACCES/);
  assert.deepEqual(leftovers(m), []);
  assert.deepEqual(fs.readdirSync(m.root), []);
});
