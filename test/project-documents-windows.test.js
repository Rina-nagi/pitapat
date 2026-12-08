// Windows 上真碰盘的门测试：建 / 绑文件夹、项目、文档三个入口，和列项目 / 快照。
// 一条测试里同一行的几个入口用 t.test 分开报，哪一格红了直接看得见。
// 真碰盘的几条别的平台上跳过——同一条判法的不分平台单测在 test/project-documents.test.js 里；
// 靠 mock 造「看不了」的两条不分平台，Mac 上也跑（判法接进产品那一句借 platform）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { open } = require('../src/db');
const ProjectDocuments = require('../src/lib/project-documents');
const MachineIdentity = require('../src/lib/machine-identity');
const { createProjectRegistry } = require('../src/lib/project-registry');

const MACHINE = '123e4567-e89b-42d3-a456-426614174003';

const windowsOnly = {
  skip: process.platform !== 'win32'
    && 'native Windows filesystem: plain directories named CON, dots at the end, 8.3 aliases, junctions',
};

function workspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-project-documents-windows-'));
}

// 删目录放在最后一步：SQLite 的库文件在 Windows 上有人开着就删不掉（EBUSY），而 after 钩子按
// 登记顺序跑（FIFO），所以这个要在每份测试 setUp 的结尾登记，排在 detach / store.close 后面。
// 删不掉也不让钩子抛：一抛，排在后面的钩子（关 watcher）就不跑了，整份会挂到文件超时。
function dispose(t, root) {
  t.after(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch (error) {
      t.diagnostic(`left the temporary tree behind: ${error.code || error.message} ${root}`);
    }
  });
}

function documentsIn(t, projectsDir) {
  const documents = new ProjectDocuments({ projectsDir });
  t.after(() => documents.detach());
  return documents;
}

function registryIn(t, root, documents, handles) {
  const store = open(path.join(root, 'mousecrew.db'));
  t.after(() => store.close());
  if (handles) handles.push(store);
  let nextId = 0;
  return createProjectRegistry({
    store,
    documents,
    machineIdentity: new MachineIdentity({ directory: root, idFactory: () => MACHINE }),
    idFactory: () => `project-${++nextId}`,
  });
}

function snapshot(projectsDir, documents, registry) {
  return { onDisk: fs.readdirSync(projectsDir).sort(), rows: registry.records(true).map(row => row.id) };
}

function rejectedWithoutChange(projectsDir, documents, registry, action, code) {
  const before = snapshot(projectsDir, documents, registry);
  assert.throws(action, error => error.statusCode === 400 && (!code || error.code === code));
  assert.deepEqual(snapshot(projectsDir, documents, registry), before, '拒了以后名册或盘上多了东西');
}

// 建 / 绑两格走名册：create 和 bindFolder 各自走一遍，都要 400、码照表、名册和盘上不变。
// 名册那边叫 Binder 的那行只建一次，绑失败不会写进去（row.folder 一直是 0），可以反复用。
let refusals = 0;

// 老库里的行 folder 是 NULL（迁移靠 bindFolder 补这一格）；照那个样子把 binder 那一行放开
function unbindFolder(store, id) {
  store.db.prepare('UPDATE projects SET folder = NULL WHERE id = ?').run(id);
  assert.equal(store.db.prepare('SELECT folder FROM projects WHERE id = ?').get(id).folder, null);
}

function refusedByRegistry(projectsDir, documents, registry, store, binder, name, code) {
  refusals += 1;
  rejectedWithoutChange(projectsDir, documents, registry,
    () => registry.create({ name: `Refused ${refusals}`, folder: name }), code);
  rejectedWithoutChange(projectsDir, documents, registry, () => registry.bindFolder(binder.id, name), code);
  assert.equal(registry.records(true).find(row => row.id === binder.id).folder, null);
}

test('Windows: names ending in a dot or a space, and colons, never reach the disk', windowsOnly, async t => {
  const root = workspace();
  const projectsDir = path.join(root, 'projects');
  const documents = documentsIn(t, projectsDir);
  const handles = [];
  const registry = registryIn(t, root, documents, handles);
  fs.mkdirSync(path.join(projectsDir, 'safe'), { recursive: true });
  fs.writeFileSync(path.join(projectsDir, 'safe', 'a.md'), '# A\n');
  dispose(t, root);

  const trailing = ['safe.', 'safe ', '.. ', '. ', '...', '.. .'];
  const colons = ['ab:c', 'safe::$INDEX_ALLOCATION', '..::$INDEX_ALLOCATION'];
  const binder = registry.create({ name: 'Binder', folder: 'binder' });
  unbindFolder(handles[0], binder.id);

  await t.test('建 / 绑文件夹', () => {
    for (const name of [...trailing, ...colons]) {
      rejectedWithoutChange(projectsDir, documents, registry,
        () => documents.ensureProjectFolder(name), 'invalid_project_name');
    }
    for (const name of [...trailing, ...colons]) {
      refusedByRegistry(projectsDir, documents, registry, handles[0], binder, name, 'invalid_project_name');
    }
  });

  await t.test('项目', () => {
    for (const name of [...trailing, ...colons]) {
      assert.throws(() => documents.projectDirectory(name), error => error.statusCode === 400);
    }
  });

  await t.test('文档', () => {
    for (const document of ['a.md:x.md', 'a.md::$DATA', 'a.md.', 'a.md ']) {
      assert.throws(() => documents.documentPath('safe', document),
        error => error.statusCode === 400 && error.code === 'invalid_document_name', document);
    }
  });

  await t.test('列项目、快照', () => {
    for (const name of [...trailing, ...colons]) {
      assert.throws(() => documents.readDocument(name, 'a.md'), error => error.statusCode === 400);
    }
    // `.. ` 要真被打开就落在 projectsDir 上一层：挡住以后那一层什么都没多（数据库那几个文件不算）
    assert.deepEqual(
      fs.readdirSync(root).filter(name => !name.startsWith('mousecrew.db')).sort(),
      ['projects'],
    );
    assert.deepEqual(fs.readdirSync(projectsDir).sort(), ['binder', 'safe']);
  });
});

test('Windows: device names are refused by name well inside three seconds', windowsOnly, async t => {
  const root = workspace();
  const projectsDir = path.join(root, 'projects');
  const documents = documentsIn(t, projectsDir);
  const handles = [];
  const registry = registryIn(t, root, documents, handles);
  fs.mkdirSync(path.join(projectsDir, 'safe'), { recursive: true });
  fs.writeFileSync(path.join(projectsDir, 'safe', 'a.md'), '# A\n');
  dispose(t, root);

  const names = ['CON', 'NUL', 'COM1', 'LPT1', 'COM0', 'LPT0', 'COM\u00b9', 'LPT\u00b3', 'CONIN$', 'CONOUT$'];
  const binder = registry.create({ name: 'Binder', folder: 'binder' });
  unbindFolder(handles[0], binder.id);

  await t.test('三个入口（子进程，3 秒）', () => {
    // 子进程里试：真要把 CON 当设备打开，卡在设备上的是这一步，不是测试进程
    const script = `
const ProjectDocuments = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'lib', 'project-documents'))});
const documents = new ProjectDocuments({ projectsDir: ${JSON.stringify(projectsDir)} });
const names = ${JSON.stringify(names)};
const results = [];
for (const name of names) {
  const calls = [
    ['folder', () => documents.ensureProjectFolder(name)],
    ['project', () => documents.projectDirectory(name)],
    ['document', () => documents.documentPath('safe', name + '.md')],
  ];
  for (const [where, call] of calls) {
    try { call(); results.push(name + '/' + where + ': not refused'); }
    catch (error) { results.push(name + '/' + where + ': ' + (error.statusCode || error.message)); }
  }
}
documents.detach();
console.log(results.join('\\n'));
`;
    const started = Date.now();
    const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 3000 });
    const elapsed = Date.now() - started;
    assert.equal(child.error && child.error.code, undefined, `设备名那几步 3 秒没跑完：${child.error && child.error.code}`);
    assert.equal(child.status, 0, child.stdout + child.stderr);
    assert.ok(elapsed < 3000, `设备名那几步用了 ${elapsed}ms`);
    for (const line of child.stdout.trim().split('\n')) {
      assert.match(line, /: 400$/, `设备名没被拒：${line}`);
    }
  });

  await t.test('建 / 绑文件夹走名册', () => {
    for (const name of names) {
      refusedByRegistry(projectsDir, documents, registry, handles[0], binder, name, 'invalid_project_name');
    }
  });

  await t.test('列项目、快照', () => {
    assert.deepEqual(fs.readdirSync(projectsDir).sort(), ['binder', 'safe']);
  });
});

test('Windows: junctions are followed by nobody, and a junction as projectsDir stops the root', windowsOnly, async t => {
  const root = workspace();
  const outside = workspace();
  const projectsDir = path.join(root, 'projects');
  const documents = documentsIn(t, projectsDir);
  const handles = [];
  const registry = registryIn(t, root, documents, handles);
  fs.mkdirSync(path.join(projectsDir, 'safe'), { recursive: true });
  fs.writeFileSync(path.join(projectsDir, 'safe', 'a.md'), '# A\n');
  fs.writeFileSync(path.join(outside, 'outside.md'), 'outside\n');
  fs.symlinkSync(outside, path.join(projectsDir, 'to-outside'), 'junction');
  fs.symlinkSync(path.join(projectsDir, 'safe'), path.join(projectsDir, 'to-sibling'), 'junction');
  // 项目里叫 x.md 的目录联接：名字像文档，内容在别处
  fs.symlinkSync(outside, path.join(projectsDir, 'safe', 'x.md'), 'junction');
  let fileLinkError = null;
  try {
    fs.symlinkSync(path.join(outside, 'outside.md'), path.join(projectsDir, 'safe', 'linked.md'), 'file');
  } catch (error) {
    // 这要文件链接权限；造不出来那条子测试要红，把实测回的码带进断言（门测试 ⛔ 空跑当过）
    fileLinkError = `file symlinks are not available here: ${error.code || error.message}`;
  }
  dispose(t, root);
  dispose(t, outside);

  const links = ['to-outside', 'to-sibling'];
  const binder = registry.create({ name: 'Binder', folder: 'binder' });
  unbindFolder(handles[0], binder.id);

  await t.test('建 / 绑文件夹', () => {
    for (const name of links) {
      rejectedWithoutChange(projectsDir, documents, registry,
        () => documents.ensureProjectFolder(name), 'invalid_project_folder');
      refusedByRegistry(projectsDir, documents, registry, handles[0], binder, name, 'invalid_project_folder');
    }
  });

  for (const name of links) {
    await t.test(`项目：指到${name === 'to-outside' ? '根外' : '根里另一个项目'}的联接`, () => {
      assert.throws(() => documents.projectDirectory(name), error => error.statusCode === 404);
      assert.throws(() => documents.readDocument(name, name === 'to-outside' ? 'outside.md' : 'a.md'), error => error.statusCode === 404);
    });
  }

  // 项目本身就是联接：经它读、经它点确认都 404
  await t.test('文档：指到根外的联接', () => {
    assert.throws(() => documents.readDocument('to-outside', 'outside.md'), error => error.statusCode === 404);
    assert.throws(
      () => documents.confirmDocument('to-outside', 'outside.md', '0'.repeat(64)),
      error => error.statusCode === 404,
    );
    // 列、读、点确认之后，外面那个文件一字不变
    assert.equal(fs.readFileSync(path.join(outside, 'outside.md'), 'utf8'), 'outside\n');
  });

  await t.test('文档：指到根里另一个项目的联接', () => {
    assert.throws(() => documents.readDocument('to-sibling', 'a.md'), error => error.statusCode === 404);
    assert.throws(() => documents.confirmDocument('to-sibling', 'a.md', '0'.repeat(64)), error => error.statusCode === 404);
  });

  // 项目里叫 x.md 的目录联接：名字像文档，读 404、点确认 404
  await t.test('文档：项目里叫 x.md 的联接', () => {
    assert.throws(() => documents.readDocument('safe', 'x.md'), error => error.statusCode === 404);
    assert.throws(() => documents.confirmDocument('safe', 'x.md', '0'.repeat(64)), error => error.statusCode === 404);
  });

  await t.test('文档：项目里叫 linked.md 的文件链接', () => {
    assert.equal(fileLinkError, null);
    assert.throws(() => documents.readDocument('safe', 'linked.md'), error => error.statusCode === 404);
  });

  await t.test('列项目、快照', () => {
    assert.deepEqual(documents.listProjects().map(project => project.name).sort(), ['binder', 'safe']);
    assert.equal(documents.readDocument('safe', 'a.md').markdown, '# A\n');
    // 列、读、点确认之后盘上两个树都没多东西
    assert.deepEqual(fs.readdirSync(projectsDir).sort(), ['binder', 'safe', 'to-outside', 'to-sibling']);
    assert.deepEqual(fs.readdirSync(outside).sort(), ['outside.md']);
  });

  await t.test('projectsDir 本身是联接就起不来', () => {
    const redirected = workspace();
    fs.mkdirSync(path.join(redirected, 'elsewhere'));
    t.after(() => {
      try {
        fs.rmSync(redirected, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      } catch (error) {
        t.diagnostic(`left the temporary tree behind: ${error.code || error.message} ${redirected}`);
      }
    });
    fs.symlinkSync(path.join(redirected, 'elsewhere'), path.join(redirected, 'projects'), 'junction');
    assert.throws(
      () => new ProjectDocuments({ projectsDir: path.join(redirected, 'projects') }),
      /projectsDir must be a plain directory/,
    );
  });
});

test('Windows: .confirmations.json in other case is the same file, unless it is a link', windowsOnly, async t => {
  const root = workspace();
  const projectsDir = path.join(root, 'projects');
  const documents = documentsIn(t, projectsDir);
  const project = path.join(projectsDir, 'safe');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'a.md'), '# A\n');
  fs.writeFileSync(path.join(project, '.CONFIRMATIONS.JSON'), '[]\n');
  dispose(t, root);

  const document = documents.readDocument('safe', 'a.md');
  let fileLinkError = null;
  try {
    fs.symlinkSync(path.join(project, 'a.md'), path.join(root, 'link-probe.json'), 'file');
  } catch (error) {
    // 造不出来这条子测试要红，把实测回的码带进断言（门测试 ⛔ 空跑当过）
    fileLinkError = `file symlinks are not available here: ${error.code || error.message}`;
  }

  await t.test('换大小写是同一个文件', () => {
    const confirmed = documents.confirmDocument('safe', 'a.md', document.contentHash);
    assert.equal(confirmed.confirmation.state, 'current');
    assert.match(fs.readFileSync(path.join(project, '.confirmations.json'), 'utf8'), /"a\.md"/);
  });

  await t.test('确认文件是链接', () => {
    assert.equal(fileLinkError, null);
    // 换大小写的那个名字成了链接：指到外面、指到项目里别的文件都拒，链接那头一字不变
    fs.rmSync(path.join(project, '.CONFIRMATIONS.JSON'));
    const outsideFile = path.join(root, 'elsewhere.json');
    fs.writeFileSync(outsideFile, 'kept\n');
    fs.symlinkSync(outsideFile, path.join(project, '.CONFIRMATIONS.JSON'), 'file');
    assert.throws(() => documents.readDocument('safe', 'a.md'), /.confirmations.json must be a plain file/);
    assert.throws(
      () => documents.confirmDocument('safe', 'a.md', document.contentHash),
      /.confirmations.json must be a plain file/,
    );
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'kept\n');
  });

  await t.test('确认文件指到项目里别的文件', () => {
    assert.equal(fileLinkError, null);
    fs.rmSync(path.join(project, '.CONFIRMATIONS.JSON'));
    fs.symlinkSync(path.join(project, 'a.md'), path.join(project, '.CONFIRMATIONS.JSON'), 'file');
    assert.throws(() => documents.readDocument('safe', 'a.md'), /.confirmations.json must be a plain file/);
    assert.equal(fs.readFileSync(path.join(project, 'a.md'), 'utf8'), '# A\n');
  });
});

// 认别名那一步回「看不了」时，经三个入口建 / 绑都要拒：去掉 ensureProjectFolder 里那一句
// 就是别名漏过去、建 / 绑成功。判法只在 Windows 上接进产品，所以这里把 platform 借过来；
// 认不出的来源照另一格一样的造法（mock lstat 报 EACCES）。
test('an alias lookup that cannot read an entry refuses the folder through every entrance', async t => {
  const root = workspace();
  const projectsDir = path.join(root, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(path.join(projectsDir, 'plain'));
  fs.mkdirSync(path.join(projectsDir, 'other'));
  const documents = documentsIn(t, projectsDir);
  const handles = [];
  const registry = registryIn(t, root, documents, handles);
  dispose(t, root);
  const binder = registry.create({ name: 'Binder', folder: 'binder' });
  unbindFolder(handles[0], binder.id);

  const real = fs.lstatSync;
  const mock = t.mock.method(fs, 'lstatSync', (target, ...options) => {
    if (path.basename(String(target)) === 'other') {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    }
    return real(target, ...options);
  });
  t.after(() => mock.mock.restore());
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  t.after(() => Object.defineProperty(process, 'platform', platform));

  await t.test('建 / 绑文件夹', () => {
    rejectedWithoutChange(projectsDir, documents, registry,
      () => documents.ensureProjectFolder('plain'), 'invalid_project_folder');
  });

  await t.test('建 / 绑文件夹走名册', () => {
    refusedByRegistry(projectsDir, documents, registry, handles[0], binder, 'plain', 'invalid_project_folder');
  });
});

// 目标自己 lstat 报 ENOENT 以外的错：回 400 invalid_project_folder，不是把原错漏出去。
// 把这一句改回「不是别名」，这格会红。
test('a project folder whose lstat fails is refused with the folder code, not the raw error', async t => {
  const root = workspace();
  const projectsDir = path.join(root, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });
  const documents = documentsIn(t, projectsDir);
  const handles = [];
  const registry = registryIn(t, root, documents, handles);
  dispose(t, root);
  const binder = registry.create({ name: 'Binder', folder: 'binder' });
  unbindFolder(handles[0], binder.id);

  const real = fs.lstatSync;
  const mock = t.mock.method(fs, 'lstatSync', (target, ...options) => {
    if (path.basename(String(target)) === 'safe') {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    }
    return real(target, ...options);
  });
  t.after(() => mock.mock.restore());
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  t.after(() => Object.defineProperty(process, 'platform', platform));

  await t.test('建 / 绑文件夹', () => {
    rejectedWithoutChange(projectsDir, documents, registry,
      () => documents.ensureProjectFolder('safe'), 'invalid_project_folder');
  });

  await t.test('建 / 绑文件夹走名册', () => {
    refusedByRegistry(projectsDir, documents, registry, handles[0], binder, 'safe', 'invalid_project_folder');
  });
});

test('Windows: an 8.3 short name cannot become a second name for an existing project', windowsOnly, async t => {
  const root = workspace();
  const projectsDir = path.join(root, 'projects');
  const long = path.join(projectsDir, 'FeatureMapLong');
  fs.mkdirSync(long, { recursive: true });
  fs.writeFileSync(path.join(long, 'a.md'), '# A\n');

  // 盘上 8.3 名关着就没有短名可指，照 W3a 的跳法带原文跳过
  let short;
  const volume = path.parse(root).root;
  try {
    const query = execFileSync('fsutil', ['8dot3name', 'query', volume], { encoding: 'utf8' });
    if (/DISABLED/.test(query)) {
      t.skip(`8.3 short names are disabled on ${volume}: ${query.trim().split('\n').join(' / ')}`);
      return;
    }
    const via = execFileSync('cmd.exe', ['/d', '/s', '/c', `for %I in ("${long}") do @echo %~sI`], { encoding: 'utf8' })
      .trim().split('\n').pop().trim();
    if (!via || path.basename(via).toLowerCase() === path.basename(long).toLowerCase()) {
      t.skip(`this folder has no 8.3 short name (for %~sI gave ${JSON.stringify(via)}): ${query.trim()}`);
      return;
    }
    short = path.basename(via);
  } catch (error) {
    t.skip(`cannot ask for the 8.3 short name: ${error.code || error.message}`);
    return;
  }
  t.diagnostic(`8.3 short name of ${path.basename(long)} is ${short}`);

  const documents = documentsIn(t, projectsDir);
  const handles = [];
  const registry = registryIn(t, root, documents, handles);
  dispose(t, root);
  const binder = registry.create({ name: 'Binder', folder: 'binder' });
  unbindFolder(handles[0], binder.id);

  await t.test('建 / 绑文件夹', () => {
    rejectedWithoutChange(projectsDir, documents, registry,
      () => documents.ensureProjectFolder(short), 'invalid_project_folder');
    refusedByRegistry(projectsDir, documents, registry, handles[0], binder, short, 'invalid_project_folder');
  });

  await t.test('项目、文档、快照', () => {
    // 用短名读照常：就是那个项目
    assert.equal(documents.projectDirectory(short), fs.realpathSync(long));
    assert.equal(documents.readDocument(short, 'a.md').markdown, '# A\n');
    assert.deepEqual(documents.listProjects().map(project => project.name).sort(), ['FeatureMapLong', 'binder']);
  });
});