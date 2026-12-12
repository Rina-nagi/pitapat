const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { execFileSync } = childProcess;
const { once } = require('node:events');
const { Worker } = require('node:worker_threads');
const FileBrowser = require('../src/lib/file-browser');
const UploadLocations = require('../src/lib/upload-locations');
const DmAttachments = require('../src/lib/dm-attachments');
const perms = require('./permission-fixture');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-files-'));
  const workspace = path.join(root, 'workspace');
  const projects = path.join(root, 'projects');
  const home = path.join(root, 'home');
  fs.mkdirSync(workspace);
  fs.mkdirSync(projects);
  fs.mkdirSync(home);
  const workspaces = [{ id: 'one', displayName: 'One', workDir: workspace }];
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    root, workspace, projects, workspaces, home,
    files: new FileBrowser({ getWorkspaces: () => workspaces, projectsDir: projects, homeDir: home }),
  };
}

function hasCode(code) {
  return error => error && error.code === code;
}

function diskTarget(absolutePath) {
  const root = path.parse(absolutePath).root;
  return [process.platform === 'win32' ? `disk:${root[0].toUpperCase()}` : 'disk', path.relative(root, absolutePath)];
}

async function delayedFifoWriter(fifo) {
  const worker = new Worker(`
    const fs = require('node:fs');
    const { parentPort, workerData } = require('node:worker_threads');
    parentPort.once('message', () => setTimeout(() => {
      const fd = fs.openSync(workerData, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
      fs.closeSync(fd);
    }, 600));
    parentPort.postMessage('ready');
  `, { eval: true, workerData: fifo });
  await once(worker, 'message');
  worker.postMessage('release');
  return worker;
}

test('locations are read live and expose workspace identities plus the projects root', (t) => {
  const { files, root, workspaces } = fixture(t);
  assert.deepEqual(files.locations(), [
    { id: 'workspace:one', kind: 'workspace', workspaceId: 'one', name: 'One' },
    { id: 'projects', kind: 'projects', name: 'Projects' },
  ]);
  const workDir = path.join(root, 'late');
  fs.mkdirSync(workDir);
  workspaces.push({ id: 'late', displayName: 'Late seat', workDir });
  assert.ok(files.locations().some(location => location.id === 'workspace:late' && location.name === 'Late seat'));
});

test('one-level listings include dotfiles, sort directories first, and show .mousecrew as viewable', (t) => {
  const { files, workspace } = fixture(t);
  for (const directory of ['z-dir', 'a-dir', '.mousecrew']) fs.mkdirSync(path.join(workspace, directory));
  for (const file of ['z.txt', 'a.txt', '.hidden']) fs.writeFileSync(path.join(workspace, file), file);

  const listed = files.list('workspace:one');

  assert.deepEqual(listed.entries.map(({ name }) => name), [
    '.mousecrew', 'a-dir', 'z-dir', '.hidden', 'a.txt', 'z.txt',
  ]);
  assert.deepEqual(listed.entries.map(({ kind }) => kind), [
    'directory', 'directory', 'directory', 'file', 'file', 'file',
  ]);
  assert.equal(listed.entries[0].restricted, false);
  assert.equal(listed.total, 6);
  assert.equal(listed.returned, 6);
  assert.equal(listed.truncated, false);
  for (const entry of listed.entries) {
    assert.equal(typeof entry.size, 'number');
    assert.match(entry.modifiedAt, /^\d{4}-\d\d-\d\dT/);
  }
});

test('credential filenames remain listed with metadata but neither read endpoint can open them', (t) => {
  const { files, workspace } = fixture(t);
  const names = ['.env', '.env.local', '.env.production.example', 'auth.json', 'credentials', 'credentials.json', '.netrc', '.npmrc', '.pypirc',
    'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_ecdsa_sk', 'id_ed25519_sk', 'certificate.pem', 'private.key', 'bundle.p12', 'bundle.pfx'];
  for (const name of names) fs.writeFileSync(path.join(workspace, name), `fixture-only-${name}`);
  const entries = files.list('workspace:one').entries;
  assert.equal(entries.length, names.length);
  for (const name of names) {
    const entry = entries.find(item => item.name === name);
    assert.equal(entry.restricted, true, name);
    assert.equal(entry.kind, 'file');
    assert.equal(entry.size, Buffer.byteLength(`fixture-only-${name}`));
    assert.match(entry.modifiedAt, /^\d{4}-\d\d-\d\dT/);
    for (const method of ['read', 'readImage']) assert.throws(() => files[method]('workspace:one', name),
      error => error.code === 'protected_path' && error.statusCode === 403, `${method} ${name}`);
  }
});

test('sample env files, public keys and ordinary text remain readable without inspecting their content', (t) => {
  const { files, workspace } = fixture(t);
  const names = ['.env.example', '.env.sample', '.env.template', 'id_ed25519.pub', 'private.key.pub', 'notes.md', 'authentication.json'];
  for (const name of names) fs.writeFileSync(path.join(workspace, name), `fixture-only-${name}`);
  const entries = files.list('workspace:one').entries;
  for (const name of names) {
    assert.equal(entries.find(item => item.name === name).restricted, false, name);
    assert.equal(files.read('workspace:one', name).content, `fixture-only-${name}`);
  }
});

test('protected names are case insensitive and match both request names and real symlink targets', (t) => {
  const { files, workspace, projects } = fixture(t);
  for (const [location, root] of [['workspace:one', workspace], ['projects', projects]]) {
    for (const name of ['.ENV', 'ID_RSA', 'AUTH.JSON', 'fixture.KEY']) fs.writeFileSync(path.join(root, name), `fixture-${name}`);
    fs.symlinkSync('.ENV', path.join(root, 'ordinary.txt'));
    fs.writeFileSync(path.join(root, 'plain.txt'), 'plain');
    fs.symlinkSync('plain.txt', path.join(root, 'credentials.json'));
    const listed = files.list(location).entries;
    for (const name of ['.ENV', 'ID_RSA', 'AUTH.JSON', 'fixture.KEY', 'ordinary.txt', 'credentials.json']) {
      assert.equal(listed.find(entry => entry.name === name).restricted, true, `${location} ${name}`);
      for (const method of ['read', 'readImage']) assert.throws(() => files[method](location, name), hasCode('protected_path'), `${method} ${name}`);
    }
  }
});

test('directories named credentials and their descendants are protected even through ordinary aliases', (t) => {
  const { files, workspace } = fixture(t);
  fs.mkdirSync(path.join(workspace, 'credentials'));
  fs.writeFileSync(path.join(workspace, 'credentials', 'ordinary.txt'), 'fixture-directory-content');
  fs.symlinkSync('credentials', path.join(workspace, 'alias'), 'dir');
  fs.symlinkSync('credentials/ordinary.txt', path.join(workspace, 'ordinary.txt'));
  const entries = files.list('workspace:one').entries;
  assert.equal(entries.find(entry => entry.name === 'credentials').kind, 'directory');
  for (const name of ['credentials', 'alias', 'ordinary.txt']) assert.equal(entries.find(entry => entry.name === name).restricted, true, name);
  for (const name of ['credentials', 'alias', 'credentials/ordinary.txt', 'alias/ordinary.txt', 'ordinary.txt']) {
    for (const method of ['list', 'read', 'readImage']) assert.throws(() => files[method]('workspace:one', name), hasCode('protected_path'), `${method} ${name}`);
  }
});

test('protected PNG is refused before any content open through both direct and ordinary symlink names', (t) => {
  const { files, workspace } = fixture(t);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=', 'base64');
  const target = path.join(workspace, 'picture.pem');
  fs.writeFileSync(target, png);
  fs.symlinkSync('picture.pem', path.join(workspace, 'picture.png'));
  const originalOpenSync = fs.openSync;
  let opened = 0;
  fs.openSync = (...args) => { opened++; return originalOpenSync(...args); };
  try {
    for (const method of ['read', 'readImage']) for (const name of ['picture.pem', 'picture.png']) {
      assert.throws(() => files[method]('workspace:one', name), error => error.code === 'protected_path' && error.statusCode === 403, `${method} ${name}`);
    }
    assert.equal(opened, 0, 'do not open protected content, even for sniffing or a prefix');
  } finally { fs.openSync = originalOpenSync; }
});

test('revalidation rejects a late swap to a credential filename before reading its descriptor', (t) => {
  const { files, workspace } = fixture(t);
  const forbidden = path.join(workspace, 'private.key');
  fs.writeFileSync(forbidden, Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('fixture-late-secret')]));
  for (const method of ['read', 'readImage']) {
    const target = path.join(workspace, `${method}.png`);
    fs.writeFileSync(target, 'allowed');
    const canonical = fs.realpathSync(target), originalOpenSync = fs.openSync, originalReadSync = fs.readSync;
    let descriptor, reads = 0;
    fs.openSync = (file, ...args) => {
      if (file !== canonical) return originalOpenSync(file, ...args);
      fs.renameSync(target, target + '.original'); fs.symlinkSync(forbidden, target);
      descriptor = originalOpenSync(file, ...args); return descriptor;
    };
    fs.readSync = (fd, ...args) => { if (fd === descriptor) reads++; return originalReadSync(fd, ...args); };
    try {
      assert.throws(() => files[method]('workspace:one', path.basename(target)), hasCode('protected_path'));
      assert.equal(typeof descriptor, 'number'); assert.equal(reads, 0);
    } finally { fs.openSync = originalOpenSync; fs.readSync = originalReadSync; }
  }
});

test('traversal, absolute paths and outward symlinks are refused while inward symlinks work', (t) => {
  const { files, root, workspace } = fixture(t);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside');
  const inside = path.join(workspace, 'inside');
  fs.mkdirSync(inside);
  fs.writeFileSync(path.join(inside, 'visible.txt'), 'inside');
  fs.symlinkSync(outside, path.join(workspace, 'outward'), 'dir');
  fs.symlinkSync(inside, path.join(workspace, 'inward'), 'dir');
  fs.symlinkSync('visible.txt', path.join(inside, 'shortcut.txt'), 'file');

  assert.throws(() => files.list('workspace:one', '../outside'), hasCode('outside_root'));
  assert.throws(() => files.read('workspace:one', path.join(outside, 'secret.txt')), hasCode('outside_root'));
  assert.throws(() => files.list('workspace:one', 'outward'), hasCode('outside_root'));
  const inward = files.list('workspace:one', 'inward').entries;
  assert.deepEqual(inward.map(entry => entry.name), ['shortcut.txt', 'visible.txt']);
  assert.equal(inward.find(entry => entry.name === 'shortcut.txt').restricted, false);
  assert.equal(files.read('workspace:one', 'inward/shortcut.txt').content, 'inside');
  assert.equal(files.read('workspace:one', 'inward/visible.txt').content, 'inside');
});

test('a workspace root symlink uses its resolved directory as the boundary', (t) => {
  const { files, root, workspace, workspaces } = fixture(t);
  fs.writeFileSync(path.join(workspace, 'visible.txt'), 'inside');
  const alias = path.join(root, 'workspace-alias');
  fs.symlinkSync(workspace, alias, 'dir');
  workspaces[0].workDir = alias;

  assert.equal(files.read('workspace:one', 'visible.txt').content, 'inside');
  assert.throws(() => files.read('workspace:one', '../outside.txt'), hasCode('outside_root'));
});

test('.mousecrew physical contents stay refused through root aliases, with only its viewable directories exempted', (t) => {
  const { files, workspace } = fixture(t);
  const storage = path.join(workspace, 'runtime-storage');
  fs.mkdirSync(storage);
  fs.symlinkSync('runtime-storage', path.join(workspace, '.mousecrew'), 'dir');
  const managed = path.join(workspace, '.mousecrew', 'mcp');
  fs.mkdirSync(managed, { recursive: true });
  fs.writeFileSync(path.join(managed, 'credentials.json'), '{"token":"secret"}');
  fs.symlinkSync('.mousecrew/mcp', path.join(workspace, 'shortcut'), 'dir');

  const root = files.list('workspace:one').entries;
  // the .mousecrew link resolves to an ordinary directory: the protected
  // name itself is locked, its target is not the released real path
  assert.equal(root.find(entry => entry.name === '.mousecrew').restricted, true);
  assert.equal(root.find(entry => entry.name === '.mousecrew').kind, 'directory');
  assert.equal(root.find(entry => entry.name === 'shortcut').restricted, true);
  for (const method of ['list', 'read']) {
    assert.throws(() => files[method]('workspace:one', '.mousecrew'),
      hasCode('protected_path'), method);
  }
  assert.throws(
    () => files.read('workspace:one', '.mousecrew/mcp/credentials.json'),
    hasCode('protected_path'),
  );
  assert.throws(() => files.list('workspace:one', '.mousecrew/mcp'), hasCode('protected_path'));
  assert.throws(() => files.list('workspace:one', 'shortcut'), hasCode('protected_path'));
  assert.throws(
    () => files.read('workspace:one', 'shortcut/credentials.json'),
    hasCode('protected_path'),
  );
});

// ── .mousecrew read-only view: handoff/, compact/ and hooks-backup/ open, the rest locked ──

const BACKUP_NAME = 'settings.json.20261202-181500';

function mousecrewFixture(t) {
  const base = fixture(t);
  const mousecrew = path.join(base.workspace, '.mousecrew');
  fs.mkdirSync(path.join(mousecrew, 'handoff', 'win1'), { recursive: true });
  fs.mkdirSync(path.join(mousecrew, 'handoff', 'paseo时期'), { recursive: true });
  fs.mkdirSync(path.join(mousecrew, 'compact', 'win1', 'retired', '2026-10-30'), { recursive: true });
  fs.mkdirSync(path.join(mousecrew, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(mousecrew, 'handoff-prewrite'), { recursive: true });
  fs.mkdirSync(path.join(mousecrew, 'background'), { recursive: true });
  fs.mkdirSync(path.join(mousecrew, 'system-prompts'), { recursive: true });
  fs.mkdirSync(path.join(mousecrew, 'uploads'), { recursive: true });
  fs.mkdirSync(path.join(mousecrew, 'hooks-backup'), { recursive: true });
  fs.mkdirSync(path.join(mousecrew, 'hooks-backup-old'), { recursive: true });
  fs.writeFileSync(path.join(mousecrew, 'handoff', 'win1', 'x.md'), 'HANDOFF-ONLY-WORD');
  fs.writeFileSync(path.join(mousecrew, 'handoff', 'paseo时期', 'y.md'), 'PASEO-HANDOFF');
  fs.writeFileSync(path.join(mousecrew, 'compact', 'win1', 'retired', '2026-10-30', 'c.md'), 'COMPACT-ONLY-WORD');
  fs.writeFileSync(path.join(mousecrew, 'sessions', 's.json'), '{}');
  fs.writeFileSync(path.join(mousecrew, 'hooks-backup', BACKUP_NAME), 'BACKUP-ONLY-WORD');
  fs.writeFileSync(path.join(mousecrew, 'hooks-backup-old', 'o.md'), 'OLD-BACKUP-WORD');
  return { ...base, mousecrew };
}

test('.mousecrew lists only its viewable directories and every viewable tree lists and reads', (t) => {
  const { files } = mousecrewFixture(t);

  const top = files.list('workspace:one', '.mousecrew');
  assert.deepEqual(top.entries.map(entry => `${entry.name}:${entry.restricted}`),
    ['compact:false', 'handoff:false', 'hooks-backup:false']);

  assert.deepEqual(files.list('workspace:one', '.mousecrew/handoff').entries.map(entry => entry.name),
    ['paseo时期', 'win1']);
  assert.deepEqual(files.list('workspace:one', '.mousecrew/compact/win1/retired/2026-10-30').entries.map(entry => entry.name),
    ['c.md']);

  assert.equal(files.read('workspace:one', '.mousecrew/handoff/win1/x.md').content, 'HANDOFF-ONLY-WORD');
  assert.equal(files.read('workspace:one', '.mousecrew/handoff/paseo时期/y.md').content, 'PASEO-HANDOFF');
  assert.equal(files.read('workspace:one', '.mousecrew/compact/win1/retired/2026-10-30/c.md').content, 'COMPACT-ONLY-WORD');
  assert.deepEqual(files.list('workspace:one', '.mousecrew/hooks-backup').entries.map(entry => `${entry.name}:${entry.restricted}`),
    [`${BACKUP_NAME}:false`]);
  assert.equal(files.read('workspace:one', `.mousecrew/hooks-backup/${BACKUP_NAME}`).content, 'BACKUP-ONLY-WORD');
});

test('.mousecrew with no viewable directory yet lists empty without error', (t) => {
  const { files, workspace } = fixture(t);
  fs.mkdirSync(path.join(workspace, '.mousecrew'));

  assert.deepEqual(files.list('workspace:one', '.mousecrew').entries, []);
});

test('.mousecrew directories other than the viewable ones stay 403', (t) => {
  const { files } = mousecrewFixture(t);

  for (const name of ['sessions', 'handoff-prewrite', 'background', 'system-prompts', 'uploads', 'hooks-backup-old']) {
    assert.throws(() => files.list('workspace:one', `.mousecrew/${name}`), hasCode('protected_path'), name);
  }
  assert.throws(() => files.read('workspace:one', '.mousecrew/sessions/s.json'), hasCode('protected_path'));
  assert.throws(() => files.read('workspace:one', '.mousecrew/handoff-prewrite/x.md'), hasCode('protected_path'));
  assert.throws(() => files.read('workspace:one', '.mousecrew/hooks-backup-old/o.md'), hasCode('protected_path'));
});

test('traversal and encoded traversal out of handoff stay refused', (t) => {
  const { files } = mousecrewFixture(t);

  for (const method of ['list', 'read']) {
    assert.throws(() => files[method]('workspace:one', '.mousecrew/handoff/../sessions/s.json'),
      error => error && (error.code === 'outside_root' || error.code === 'protected_path'), method);
    assert.throws(() => files[method]('workspace:one', '.mousecrew/handoff/%2e%2e/sessions/s.json'),
      error => error && (error.code === 'outside_root' || error.code === 'protected_path' || error.code === 'path_not_found'), method);
  }
});

test('symlinks inside handoff cannot escape to other .mousecrew data or outside the workspace', (t) => {
  const { files, mousecrew, root } = mousecrewFixture(t);
  fs.symlinkSync(path.join(mousecrew, 'sessions'), path.join(mousecrew, 'handoff', 'leak'), 'dir');
  fs.symlinkSync(path.join(root, 'outside'), path.join(mousecrew, 'handoff', 'outward'), 'dir');
  fs.mkdirSync(path.join(root, 'outside'));
  fs.writeFileSync(path.join(root, 'outside', 'secret.txt'), 'outside');

  for (const method of ['list', 'read']) {
    assert.throws(() => files[method]('workspace:one', '.mousecrew/handoff/leak'),
      error => error && ['protected_path', 'outside_root'].includes(error.code), `leak ${method}`);
    assert.throws(() => files[method]('workspace:one', '.mousecrew/handoff/outward'),
      error => error && ['protected_path', 'outside_root'].includes(error.code), `outward ${method}`);
  }
  // and the two links show restricted in the listing rather than opening
  const entries = files.list('workspace:one', '.mousecrew/handoff').entries;
  assert.equal(entries.find(entry => entry.name === 'leak').restricted, true);
  assert.equal(entries.find(entry => entry.name === 'outward').restricted, true);
});

test('a symlinked handoff directory itself is not exempted', (t) => {
  const { files, workspace, mousecrew, root } = mousecrewFixture(t);
  fs.rmSync(path.join(mousecrew, 'handoff'), { recursive: true });
  // pointing outside the workspace: the boundary refuses before the protected check
  const outside = path.join(root, 'outside-handoff');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(mousecrew, 'handoff'), 'dir');
  assert.throws(() => files.list('workspace:one', '.mousecrew/handoff'), hasCode('outside_root'));
  // pointing somewhere else inside the workspace: still not the viewable real path
  fs.rmSync(path.join(mousecrew, 'handoff'));
  const inside = path.join(workspace, 'relocated-handoff');
  fs.mkdirSync(inside);
  fs.writeFileSync(path.join(inside, 'x.md'), 'relocated');
  fs.symlinkSync(inside, path.join(mousecrew, 'handoff'), 'dir');
  assert.throws(() => files.list('workspace:one', '.mousecrew/handoff'), hasCode('protected_path'));
  assert.throws(() => files.read('workspace:one', '.mousecrew/handoff/x.md'), hasCode('protected_path'));
});

test('a workspace alias into .mousecrew/handoff opens — the real target is viewable', (t) => {
  const { files, workspace, mousecrew } = mousecrewFixture(t);
  fs.symlinkSync(path.join('.mousecrew', 'handoff'), path.join(workspace, 'handoff-alias'), 'dir');
  const aliasName = caseInsensitiveVolume(workspace) ? 'HANDOFF-ALIAS' : 'handoff-alias';
  if (aliasName !== 'handoff-alias') {
    fs.renameSync(path.join(workspace, 'handoff-alias'), path.join(workspace, aliasName));
  }

  const listed = files.list('workspace:one');
  assert.equal(listed.entries.find(entry => entry.name === aliasName).restricted, false);
  assert.equal(files.read('workspace:one', `${aliasName}/win1/x.md`).content, 'HANDOFF-ONLY-WORD');
  assert.deepEqual(files.list('workspace:one', aliasName).entries.map(entry => entry.name),
    ['paseo时期', 'win1']);

  // an alias straight at the protected root itself lists the filtered viewable ones
  const rootAlias = path.join(workspace, 'managed-alias');
  fs.symlinkSync('.mousecrew', rootAlias, 'dir');
  assert.deepEqual(files.list('workspace:one', 'managed-alias').entries.map(entry => entry.name).sort(),
    ['compact', 'handoff', 'hooks-backup']);
  // but an alias into the rest of .mousecrew is still refused
  fs.symlinkSync('.mousecrew/sessions', path.join(workspace, 'sessions-alias'), 'dir');
  assert.equal(files.list('workspace:one').entries
    .find(entry => entry.name === 'sessions-alias').restricted, true);
  for (const method of ['list', 'read']) {
    assert.throws(() => files[method]('workspace:one', 'sessions-alias/s.json'),
      hasCode('protected_path'), `sessions-alias ${method}`);
  }
  assert.ok(fs.existsSync(path.join(mousecrew, 'handoff')), 'fixture sanity');
});

// True on case-insensitive volumes (this Mac's APFS): two differently-cased
// names landing on the same file means the judgement must treat them as one.
function caseInsensitiveVolume(directory) {
  fs.writeFileSync(path.join(directory, 'CaSeProbe'), 'x');
  const folds = fs.existsSync(path.join(directory, 'caseprobe'));
  fs.rmSync(path.join(directory, 'CaSeProbe'));
  return folds;
}

test('case variants of .mousecrew and its viewable names never reach another directory', (t) => {
  const { files, mousecrew, workspace } = mousecrewFixture(t);
  const ci = caseInsensitiveVolume(workspace);
  const readOrRefused = (relative) => {
    try {
      return files.read('workspace:one', relative).content;
    } catch (error) {
      return error.code;
    }
  };

  // Same disk object ⇒ same verdict as the canonical spelling; a different
  // object (case-sensitive volume) is refused, never reads another file.
  // .mousecrew/SESSIONS names the protected directory: refused either way
  // (protected_path when it folds onto the real one, path_not_found on a
  // case-sensitive volume where it is a different, missing object).
  for (const relative of ['.mousecrew/SESSIONS/s.json', '.MOUSECREW/SESSIONS/s.json',
      '.MOUSECREW/SESSIONS']) {
    const answer = readOrRefused(relative);
    assert.ok(answer === 'protected_path' || answer === 'path_not_found', `${relative} → ${answer}`);
  }
  for (const relative of ['.MOUSECREW/HANDOFF/win1/x.md', '.mousecrew/HANDOFF/win1/x.md',
      '.mousecrew/Handoff/win1/x.md']) {
    const answer = readOrRefused(relative);
    if (ci) assert.equal(answer, 'HANDOFF-ONLY-WORD', relative);
    else assert.ok(answer === 'protected_path' || answer === 'path_not_found',
      `${relative} → ${answer}`);
  }

  if (!ci) {
    // A real HANDOFF directory holding content: verbatim different from the
    // released name, so it stays locked even though its content is real.
    fs.mkdirSync(path.join(mousecrew, 'HANDOFF'), { recursive: true });
    fs.writeFileSync(path.join(mousecrew, 'HANDOFF', 'x.md'), 'OTHER-DIR-WORD');
    assert.equal(readOrRefused('.mousecrew/HANDOFF/x.md'), 'protected_path');
    assert.throws(() => files.list('workspace:one', '.mousecrew/HANDOFF'), hasCode('protected_path'));
    const listed = files.list('workspace:one', '.mousecrew').entries.map(entry => entry.name).sort();
    assert.ok(!listed.includes('HANDOFF'), `HANDOFF must not appear: ${listed}`);
    fs.mkdirSync(path.join(workspace, '.mouſecrew'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.mouſecrew', 'n.txt'), 'FOLDED-REALNAME');
    assert.throws(() => files.read('workspace:one', '.mouſecrew/n.txt'),
      hasCode('protected_path'), 'a literal .mouſecrew directory carries the protected name');
  }
});

test('folded and mis-cased spellings of .mousecrew land on the same verdict as the real name', (t) => {
  const { files, mousecrew, workspace } = mousecrewFixture(t);
  if (!caseInsensitiveVolume(workspace)) {
    // Different objects on a case-sensitive volume: plain refusals.
    for (const relative of ['.mouſecrew/sessions/s.json', '.mouſecrew/handoff/win1/x.md',
        '.mousecrew/handoff/win1/credentialſ.json']) {
      const code = (() => { try { files.read('workspace:one', relative); return 'read'; } catch (e) { return e.code; } })();
      assert.ok(code === 'path_not_found' || code === 'protected_path', `${relative} → ${code}`);
    }
    return;
  }

  // APFS folds ſ→s; NTFS keeps that spelling distinct from the canonical name.
  const readOrRefused = (relative) => {
    try {
      return files.read('workspace:one', relative).content;
    } catch (error) {
      return error.code;
    }
  };
  const refused = process.platform === 'win32' ? /^(protected_path|path_not_found)$/ : /^protected_path$/;
  fs.writeFileSync(path.join(mousecrew, 'system-prompts', 'x.md'), 'SP-WORD');
  fs.writeFileSync(path.join(mousecrew, 'handoff-prewrite', 'x.md'), 'PW-WORD');
  assert.match(readOrRefused('.mouſecrew/sessions/s.json'), refused);
  assert.match(readOrRefused('.mouſecrew/system-prompts/x.md'), refused);
  assert.match(readOrRefused('.mouſecrew/handoff-prewrite/x.md'), refused);
  // folded name inside a real nested .mousecrew — the request spelling
  // alone names the protected tree, so the refusal is by name
  fs.mkdirSync(path.join(workspace, 'sub', '.mouſecrew', 'handoff'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'sub', '.mouſecrew', 'handoff', 'x.md'), 'SUB');
  assert.equal(readOrRefused('sub/.mouſecrew/handoff/x.md'), 'protected_path');
  assert.equal(readOrRefused('.mouſecrew/handoff/win1/x.md'), process.platform === 'win32' ? 'path_not_found' : 'HANDOFF-ONLY-WORD');
  fs.writeFileSync(path.join(mousecrew, 'handoff', 'win1', 'credentials.json'), '{}');
  assert.match(readOrRefused('.mousecrew/handoff/win1/credentialſ.json'), refused);
  // a folded .mousecrew nested inside handoff stays protected too
  const nested = path.join(mousecrew, 'handoff', 'win1', '.mousecrew');
  fs.mkdirSync(path.join(nested, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(nested, 'sessions', 'n.txt'), 'NESTED-WORD');
  assert.equal(readOrRefused('.mousecrew/handoff/win1/.mouſecrew/sessions/n.txt'), 'protected_path');
});

test('a mis-cased .MOUSECREW on disk is still the protected name — locked on every volume', (t) => {
  const { files, workspace } = fixture(t);
  const managed = path.join(workspace, '.MOUSECREW');
  fs.mkdirSync(path.join(managed, 'handoff', 'win1'), { recursive: true });
  fs.mkdirSync(path.join(managed, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(managed, 'handoff', 'win1', 'x.md'), 'MISCASED-HANDOFF');
  fs.writeFileSync(path.join(managed, 'sessions', 's.json'), '{}');

  if (!caseInsensitiveVolume(workspace)) {
    // A literal .MOUSECREW directory is a different object from .mousecrew
    // here — and it still carries the protected name, so it stays locked.
    assert.equal(files.list('workspace:one').entries
      .find(entry => entry.name === '.MOUSECREW').restricted, true);
    for (const relative of ['.MOUSECREW', '.MOUSECREW/handoff/win1/x.md',
        '.MOUSECREW/sessions/s.json']) {
      for (const method of ['list', 'read']) {
        assert.throws(() => files[method]('workspace:one', relative),
          hasCode('protected_path'), `${method} ${relative}`);
      }
    }
    return;
  }

  // On a folding volume .mousecrew names this same directory; its real path
  // is .MOUSECREW — verbatim different from the released shape — so the
  // listing shows the entry but nothing inside opens.
  assert.throws(() => files.list('workspace:one', '.mousecrew'), hasCode('protected_path'));
  assert.throws(() => files.read('workspace:one', '.mousecrew/handoff/win1/x.md'),
    hasCode('protected_path'));
  assert.throws(() => files.read('workspace:one', '.mousecrew/sessions/s.json'),
    hasCode('protected_path'));
  assert.throws(() => files.list('workspace:one', '.mousecrew/sessions'), hasCode('protected_path'));
});

test('a workDir whose casing differs from disk still judges by the disk names', (t) => {
  const base = fixture(t);
  const workspace = base.workspace;
  const managed = path.join(workspace, '.mousecrew');
  fs.mkdirSync(path.join(managed, 'handoff', 'win1'), { recursive: true });
  fs.mkdirSync(path.join(managed, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(managed, 'handoff', 'win1', 'x.md'), 'CASING-HANDOFF');
  // Point the configured workDir at a differently-cased spelling of the same
  // directory (the workspace dir itself is the mis-cased candidate here).
  const miscased = path.join(path.dirname(workspace), path.basename(workspace).toUpperCase());
  let files;
  try {
    files = new FileBrowser({
      getWorkspaces: () => [{ id: 'one', displayName: 'One', workDir: miscased }],
      projectsDir: base.projects, homeDir: base.home,
    });
    files.list('workspace:one');
  } catch (error) {
    if (error.code === 'location_unavailable') return;   // case-sensitive volume: different object
    throw error;
  }
  const entries = files.list('workspace:one', '.mousecrew').entries;
  assert.deepEqual(entries.map(entry => entry.name).sort(), ['handoff']);
  assert.equal(files.read('workspace:one', '.mousecrew/handoff/win1/x.md').content, 'CASING-HANDOFF');
  assert.throws(() => files.list('workspace:one', '.mousecrew/sessions'), hasCode('protected_path'));
});

test('credential filenames inside the viewable directories stay protected', (t) => {
  const { files, mousecrew } = mousecrewFixture(t);
  fs.writeFileSync(path.join(mousecrew, 'handoff', 'win1', 'credentials.json'), '{}');

  assert.equal(files.list('workspace:one', '.mousecrew/handoff/win1').entries
    .find(entry => entry.name === 'credentials.json').restricted, true);
  assert.throws(() => files.read('workspace:one', '.mousecrew/handoff/win1/credentials.json'), hasCode('protected_path'));

  // a real file whose own name folds onto a credential name is refused too —
  // the real-target check folds before comparing
  fs.writeFileSync(path.join(mousecrew, 'handoff', 'win1', 'credentialſ.json'), 'REAL-FOLDED');
  fs.writeFileSync(path.join(mousecrew, 'handoff', 'win1', 'id_rſa'), 'REAL-FOLDED-KEY');
  for (const name of ['credentialſ.json', 'id_rſa']) {
    assert.throws(() => files.read('workspace:one', `.mousecrew/handoff/win1/${name}`),
      hasCode('protected_path'), name);
  }

  // an ordinary symlink pointing at a plain file reads through: neither
  // the link name nor the target name hits the credential rules
  fs.writeFileSync(path.join(mousecrew, 'handoff', 'win1', 'aaa.md'), 'PLAIN-TARGET');
  fs.symlinkSync('aaa.md', path.join(mousecrew, 'handoff', 'win1', 'shortcut-cred.json'), 'file');
  assert.equal(files.read('workspace:one', '.mousecrew/handoff/win1/shortcut-cred.json').content,
    'PLAIN-TARGET');

  // a symlink whose own name folds onto a credential name, pointing at a
  // plain file: the literal credential spelling refuses by name, while the
  // folded spelling reads the plain target — the request missed the literal
  // name and aaa.md was always readable
  // (the real credentialſ.json file above already proved its refusal; reuse
  // the name for a link)
  fs.rmSync(path.join(mousecrew, 'handoff', 'win1', 'credentialſ.json'));
  fs.symlinkSync('aaa.md', path.join(mousecrew, 'handoff', 'win1', 'credentialſ.json'), 'file');
  assert.throws(() => files.read('workspace:one', '.mousecrew/handoff/win1/credentials.json'),
    hasCode('protected_path'), 'the literal credential name still refuses');
  assert.equal(files.read('workspace:one', '.mousecrew/handoff/win1/credentialſ.json').content,
    'PLAIN-TARGET', 'folded spelling reads the plain link target');
});

test('a nested .mousecrew anywhere but the workspace root stays protected', (t) => {
  const { files, workspace } = mousecrewFixture(t);
  const nested = path.join(workspace, 'sub', '.mousecrew');
  fs.mkdirSync(path.join(nested, 'handoff'), { recursive: true });
  fs.writeFileSync(path.join(nested, 'handoff', 'x.md'), 'nested');

  assert.equal(files.list('workspace:one', 'sub').entries.find(entry => entry.name === '.mousecrew').restricted, true);
  assert.throws(() => files.list('workspace:one', 'sub/.mousecrew'), hasCode('protected_path'));
  assert.throws(() => files.list('workspace:one', 'sub/.mousecrew/handoff'), hasCode('protected_path'));
  assert.throws(() => files.read('workspace:one', 'sub/.mousecrew/handoff/x.md'), hasCode('protected_path'));
});

test('a .mousecrew nested inside the viewable directories stays protected by name and by link', (t) => {
  const { files, mousecrew } = mousecrewFixture(t);
  const buried = path.join(mousecrew, 'handoff', 'win1', '.mousecrew');
  fs.mkdirSync(path.join(buried, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(buried, 'sessions', 'private.txt'), 'NESTED-SESSION-SECRET');

  // reading through the second .mousecrew is refused, and the listing marks it
  for (const method of ['list', 'read', 'readImage']) {
    assert.throws(() => files[method]('workspace:one', '.mousecrew/handoff/win1/.mousecrew'),
      hasCode('protected_path'), `${method} nested .mousecrew`);
    assert.throws(() => files[method]('workspace:one', '.mousecrew/handoff/win1/.mousecrew/sessions/private.txt'),
      hasCode('protected_path'), `${method} file inside it`);
  }
  const entries = files.list('workspace:one', '.mousecrew/handoff/win1').entries;
  assert.equal(entries.find(entry => entry.name === '.mousecrew').restricted, true);

  // reached through an innocent-looking link instead of the name, still refused
  fs.symlinkSync(buried, path.join(mousecrew, 'handoff', 'sneak'), 'dir');
  assert.throws(() => files.list('workspace:one', '.mousecrew/handoff/sneak'), hasCode('protected_path'));
  assert.throws(() => files.read('workspace:one', '.mousecrew/handoff/sneak/sessions/private.txt'),
    hasCode('protected_path'));
});

test('a handoff link into an ordinary workspace directory lists and reads refused alike', (t) => {
  const { files, workspace, mousecrew } = mousecrewFixture(t);
  fs.mkdirSync(path.join(workspace, 'ordinary'));
  fs.writeFileSync(path.join(workspace, 'ordinary', 'o.txt'), 'ordinary file');
  fs.symlinkSync(path.join(workspace, 'ordinary'), path.join(mousecrew, 'handoff', 'outside-mousecrew'), 'dir');

  // the entry is marked restricted — the same answer resolve gives, not a
  // clickable row that 403s on open
  const entries = files.list('workspace:one', '.mousecrew/handoff').entries;
  assert.equal(entries.find(entry => entry.name === 'outside-mousecrew').restricted, true);
  assert.throws(() => files.list('workspace:one', '.mousecrew/handoff/outside-mousecrew'), hasCode('protected_path'));
  assert.throws(() => files.read('workspace:one', '.mousecrew/handoff/outside-mousecrew/o.txt'),
    hasCode('protected_path'));
});

test('.mousecrew under the projects and home roots stays fully locked — the exemption is workspace-only', (t) => {
  const { files, projects, home } = fixture(t);
  // the protected root sitting directly on a non-workspace root
  fs.mkdirSync(path.join(projects, '.mousecrew', 'handoff'), { recursive: true });
  fs.writeFileSync(path.join(projects, '.mousecrew', 'handoff', 'x.md'), 'ROOT-PROTECTED');
  for (const relative of ['.mousecrew', '.mousecrew/handoff', '.mousecrew/handoff/x.md']) {
    for (const method of ['list', 'read']) {
      assert.throws(() => files[method]('projects', relative),
        hasCode('protected_path'), `projects:${relative} ${method}`);
    }
  }
  for (const [location, dir] of [['projects', path.join(projects, 'someproject')], ['home', home]]) {
    fs.mkdirSync(path.join(dir, '.mousecrew', 'handoff', 'win1'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.mousecrew', 'handoff', 'win1', 'x.md'), `${location} handoff`);
  }

  for (const [location, relative] of [
    ['projects', 'someproject/.mousecrew/handoff/win1/x.md'],
    ['home', '.mousecrew/handoff/win1/x.md'],
  ]) {
    for (const method of ['list', 'read']) {
      assert.throws(() => files[method](location, relative),
        hasCode('protected_path'), `${method} ${location}:${relative}`);
    }
  }
  // a workspace-root-shaped .mousecrew under home still lists locked
  assert.equal(files.list('home').entries.find(entry => entry.name === '.mousecrew').restricted, true);
});

test('.mousecrew that is a symlink to an ordinary file or directory inside the workspace stays refused', (t) => {
  const { files, workspace } = fixture(t);
  fs.writeFileSync(path.join(workspace, 'plain.md'), 'PLAIN-FILE');
  fs.symlinkSync(path.join(workspace, 'plain.md'), path.join(workspace, '.mousecrew'), 'file');

  // The .mousecrew link makes the ordinary file itself the protected root —
  // both names for that object lock, and the viewable names cannot open it.
  for (const name of ['.mousecrew', 'plain.md']) {
    assert.equal(files.list('workspace:one').entries.find(entry => entry.name === name).restricted,
      true, name);
  }
  assert.throws(() => files.read('workspace:one', '.mousecrew'), hasCode('protected_path'));
  assert.throws(() => files.read('workspace:one', 'plain.md'), hasCode('protected_path'));
  assert.throws(() => files.list('workspace:one', '.mousecrew'), hasCode('protected_path'));
  assert.throws(() => files.read('workspace:one', '.mousecrew/handoff/win1/x.md'),
    hasCode('path_not_found'));   // ENOTDIR: plain.md is not a directory

  fs.rmSync(path.join(workspace, '.mousecrew'));
  fs.mkdirSync(path.join(workspace, 'ordinary-dir'));
  fs.writeFileSync(path.join(workspace, 'ordinary-dir', 'o.txt'), 'ORDINARY');
  fs.symlinkSync(path.join(workspace, 'ordinary-dir'), path.join(workspace, '.mousecrew'), 'dir');

  // Pointed at an ordinary directory the name still locks: its real path is
  // not under the released names, so nothing through it opens.
  assert.equal(files.list('workspace:one').entries.find(entry => entry.name === '.mousecrew').restricted, true);
  for (const method of ['list', 'read']) {
    assert.throws(() => files[method]('workspace:one', '.mousecrew'),
      hasCode('protected_path'), method);
  }
  // the link's target counts as the protected root — its contents lock too
  assert.throws(() => files.read('workspace:one', '.mousecrew/o.txt'), hasCode('protected_path'));
  assert.throws(() => files.read('workspace:one', 'ordinary-dir/o.txt'), hasCode('protected_path'));
});

test('a handoff symlink pointing at compact is exempted — the real path stays inside a viewable directory', (t) => {
  const { files, mousecrew } = mousecrewFixture(t);
  fs.rmSync(path.join(mousecrew, 'handoff'), { recursive: true });
  fs.symlinkSync(path.join(mousecrew, 'compact'), path.join(mousecrew, 'handoff'), 'dir');

  assert.deepEqual(files.list('workspace:one', '.mousecrew').entries.map(entry => entry.name).sort(),
    ['compact', 'handoff', 'hooks-backup']);
  assert.equal(files.read('workspace:one', '.mousecrew/handoff/win1/retired/2026-10-30/c.md').content,
    'COMPACT-ONLY-WORD');
  assert.deepEqual(files.list('workspace:one', '.mousecrew/handoff').entries.map(entry => entry.name), ['win1']);
});

test('a symlink NAMED .mousecrew inside handoff is protected but stays openable nowhere deeper', (t) => {
  const { files, mousecrew } = mousecrewFixture(t);
  // The link name is protected, so the entry itself is marked — its target
  // is viewable, though, and a request that never spells .mousecrew again
  // reads through it; only a request segment repeating the name refuses.
  fs.symlinkSync(path.join(mousecrew, 'handoff', 'win1'),
    path.join(mousecrew, 'handoff', 'win1', '.mousecrew'), 'dir');

  const entry = files.list('workspace:one', '.mousecrew/handoff/win1').entries
    .find(item => item.name === '.mousecrew');
  assert.equal(entry.restricted, true, 'the name itself is protected');
  assert.throws(() => files.read('workspace:one', '.mousecrew/handoff/win1/.mousecrew/x.md'),
    hasCode('protected_path'), 'a second .mousecrew segment refuses by spelling');
  assert.equal(files.read('workspace:one', '.mousecrew/handoff/win1/x.md').content, 'HANDOFF-ONLY-WORD');
});

test('a .mousecrew that is a plain file or a link to one stays refused', (t) => {
  const { files, workspace, root } = mousecrewFixture(t);
  fs.rmSync(path.join(workspace, '.mousecrew'), { recursive: true });
  fs.writeFileSync(path.join(root, 'disguised'), 'not a directory');
  fs.symlinkSync(path.join(root, 'disguised'), path.join(workspace, '.mousecrew'));

  const entry = files.list('workspace:one').entries.find(item => item.name === '.mousecrew');
  assert.equal(entry.restricted, true);
  // the link lands outside the location, so the boundary may refuse before the
  // protected check ever runs — either 403 is a refusal
  for (const method of ['read', 'list']) {
    assert.throws(() => files[method]('workspace:one', '.mousecrew'),
      error => error && error.statusCode === 403, method);
  }

  // a real plain FILE named .mousecrew — realSegs is the name itself, so only
  // the isDirectory arm of the root branch refuses it
  fs.rmSync(path.join(workspace, '.mousecrew'), { force: true });
  fs.writeFileSync(path.join(workspace, '.mousecrew'), 'SECRET-IN-FILE');
  assert.equal(files.list('workspace:one').entries
    .find(item => item.name === '.mousecrew').restricted, true);
  assert.throws(() => files.read('workspace:one', '.mousecrew'),
    hasCode('protected_path'));
  assert.throws(() => files.list('workspace:one', '.mousecrew'),
    error => error && error.statusCode === 403, 'listing the file');

  // an alias pointing AT that file shares the refusal
  fs.symlinkSync('.mousecrew', path.join(workspace, 'a-file'), 'file');
  assert.equal(files.list('workspace:one').entries
    .find(item => item.name === 'a-file').restricted, true);
  assert.throws(() => files.read('workspace:one', 'a-file'),
    hasCode('protected_path'));
});

test('a secret path spelled differently than disk is still refused', (t) => {
  const base = fixture(t);
  if (!caseInsensitiveVolume(base.workspace)) return;   // mis-spelled config names a different object here
  const secret = path.join(base.workspace, 'Secret');
  fs.mkdirSync(secret, { recursive: true });
  fs.writeFileSync(path.join(secret, 'data.txt'), 'FIXTURE-SECRET');
  const files = new FileBrowser({
    getWorkspaces: () => [{ id: 'one', displayName: 'One', workDir: base.workspace }],
    projectsDir: base.projects, homeDir: base.home,
    protectedPaths: [path.join(base.workspace, 'SECRET')],
  });
  // the config spelling itself refuses — a coordinate change in the
  // secret gate (e.g. .native coordinates) would open it
  assert.throws(() => files.read('workspace:one', 'SECRET/data.txt'),
    hasCode('protected_path'));
});

test('an alias into handoff-prewrite and an alias into a nested .mousecrew stay refused', (t) => {
  const { files, workspace, mousecrew } = mousecrewFixture(t);
  // only the exact VIEWABLE real-path match releases — a real-path prefix
  // check would open handoff-prewrite too
  fs.symlinkSync('.mousecrew/handoff-prewrite', path.join(workspace, 'a-prewrite'), 'dir');
  fs.writeFileSync(path.join(mousecrew, 'handoff-prewrite', 'w.md'), 'PREWRITE');
  assert.equal(files.list('workspace:one').entries
    .find(item => item.name === 'a-prewrite').restricted, true);
  assert.throws(() => files.read('workspace:one', 'a-prewrite/w.md'),
    hasCode('protected_path'));

  // a real path segment named .mousecrew below the root refuses even though
  // the request spelled nothing protected
  fs.mkdirSync(path.join(workspace, 'sub', '.mousecrew', 'handoff'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'sub', '.mousecrew', 'handoff', 'n.md'), 'NESTED');
  fs.symlinkSync('sub/.mousecrew', path.join(workspace, 'a-nested'), 'dir');
  assert.equal(files.list('workspace:one').entries
    .find(item => item.name === 'a-nested').restricted, true);
  assert.throws(() => files.read('workspace:one', 'a-nested/handoff/n.md'),
    hasCode('protected_path'));
});

// ── hooks-backup/: where a Hook move keeps the original settings files ──

test('Hook move backups list and read, every backup of the move', (t) => {
  const { files, mousecrew } = mousecrewFixture(t);
  fs.writeFileSync(path.join(mousecrew, 'hooks-backup', 'settings.local.json.20261202-181500-2'), 'LOCAL-BACKUP-WORD');

  assert.deepEqual(files.list('workspace:one', '.mousecrew/hooks-backup').entries
    .map(entry => `${entry.name}:${entry.restricted}`),
  [`${BACKUP_NAME}:false`, 'settings.local.json.20261202-181500-2:false']);
  assert.equal(files.read('workspace:one', '.mousecrew/hooks-backup/settings.local.json.20261202-181500-2').content,
    'LOCAL-BACKUP-WORD');
});

test('credential filenames inside hooks-backup stay protected', (t) => {
  const { files, mousecrew } = mousecrewFixture(t);
  fs.writeFileSync(path.join(mousecrew, 'hooks-backup', 'auth.json'), '{}');
  fs.writeFileSync(path.join(mousecrew, 'hooks-backup', '.env'), 'K=V');

  const entries = files.list('workspace:one', '.mousecrew/hooks-backup').entries;
  for (const name of ['auth.json', '.env']) {
    assert.equal(entries.find(entry => entry.name === name).restricted, true, name);
    assert.throws(() => files.read('workspace:one', `.mousecrew/hooks-backup/${name}`), hasCode('protected_path'), name);
  }
});

test('links inside hooks-backup cannot reach other .mousecrew data or leave the workspace', (t) => {
  const { files, mousecrew, root } = mousecrewFixture(t);
  fs.mkdirSync(path.join(root, 'outside'));
  fs.writeFileSync(path.join(root, 'outside', 'secret.txt'), 'outside');
  fs.symlinkSync(path.join(mousecrew, 'sessions'), path.join(mousecrew, 'hooks-backup', 'leak'), 'dir');
  fs.symlinkSync(path.join(root, 'outside'), path.join(mousecrew, 'hooks-backup', 'outward'), 'dir');

  for (const name of ['leak', 'outward']) {
    for (const method of ['list', 'read']) {
      assert.throws(() => files[method]('workspace:one', `.mousecrew/hooks-backup/${name}`),
        error => error && ['protected_path', 'outside_root'].includes(error.code), `${name} ${method}`);
    }
  }
  assert.throws(() => files.read('workspace:one', '.mousecrew/hooks-backup/leak/s.json'), hasCode('protected_path'));
  assert.throws(() => files.read('workspace:one', '.mousecrew/hooks-backup/outward/secret.txt'),
    error => error && ['protected_path', 'outside_root'].includes(error.code));
  const entries = files.list('workspace:one', '.mousecrew/hooks-backup').entries;
  for (const name of ['leak', 'outward']) {
    assert.equal(entries.find(entry => entry.name === name).restricted, true, name);
  }
});

test('a hooks-backup that is itself a link is not exempted', (t) => {
  const { files, workspace, mousecrew, root } = mousecrewFixture(t);
  const backups = path.join(mousecrew, 'hooks-backup');
  fs.rmSync(backups, { recursive: true });
  const outside = path.join(root, 'outside-backups');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, BACKUP_NAME), 'OUTSIDE');
  fs.symlinkSync(outside, backups, 'dir');
  assert.throws(() => files.list('workspace:one', '.mousecrew/hooks-backup'), hasCode('outside_root'));
  assert.throws(() => files.read('workspace:one', `.mousecrew/hooks-backup/${BACKUP_NAME}`), hasCode('outside_root'));

  for (const target of [path.join(mousecrew, 'sessions'), path.join(workspace, 'relocated-backups')]) {
    fs.rmSync(backups);
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, BACKUP_NAME), 'RELOCATED');
    fs.symlinkSync(target, backups, 'dir');
    assert.equal(files.list('workspace:one', '.mousecrew').entries
      .find(entry => entry.name === 'hooks-backup').restricted, true, target);
    assert.throws(() => files.list('workspace:one', '.mousecrew/hooks-backup'), hasCode('protected_path'), target);
    assert.throws(() => files.read('workspace:one', `.mousecrew/hooks-backup/${BACKUP_NAME}`),
      hasCode('protected_path'), target);
  }
});

test('a directory only named like hooks-backup stays 403, spelled directly or reached through a workspace alias', (t) => {
  const { files, workspace } = mousecrewFixture(t);
  for (const relative of ['.mousecrew/hooks-backup-old', '.mousecrew/hooks-backup-old/o.md']) {
    for (const method of ['list', 'read']) {
      assert.throws(() => files[method]('workspace:one', relative), hasCode('protected_path'), `${method} ${relative}`);
    }
  }
  fs.symlinkSync('.mousecrew/hooks-backup-old', path.join(workspace, 'a-old'), 'dir');
  assert.equal(files.list('workspace:one').entries.find(item => item.name === 'a-old').restricted, true);
  assert.throws(() => files.list('workspace:one', 'a-old'), hasCode('protected_path'));
  assert.throws(() => files.read('workspace:one', 'a-old/o.md'), hasCode('protected_path'));
});

test('case variants of hooks-backup reach the backups only when they are the same disk object', (t) => {
  const { files, mousecrew, workspace } = mousecrewFixture(t);
  const ci = caseInsensitiveVolume(workspace);
  const readOrRefused = (relative) => {
    try {
      return files.read('workspace:one', relative).content;
    } catch (error) {
      return error.code;
    }
  };

  for (const relative of [`.mousecrew/HOOKS-BACKUP/${BACKUP_NAME}`, `.MOUSECREW/Hooks-Backup/${BACKUP_NAME}`]) {
    const answer = readOrRefused(relative);
    if (ci) assert.equal(answer, 'BACKUP-ONLY-WORD', relative);
    else assert.ok(answer === 'protected_path' || answer === 'path_not_found', `${relative} → ${answer}`);
  }
  if (!ci) {
    fs.mkdirSync(path.join(mousecrew, 'HOOKS-BACKUP'));
    fs.writeFileSync(path.join(mousecrew, 'HOOKS-BACKUP', 'x.md'), 'OTHER-DIR-WORD');
    assert.equal(readOrRefused('.mousecrew/HOOKS-BACKUP/x.md'), 'protected_path');
    assert.throws(() => files.list('workspace:one', '.mousecrew/HOOKS-BACKUP'), hasCode('protected_path'));
    assert.ok(!files.list('workspace:one', '.mousecrew').entries.some(entry => entry.name === 'HOOKS-BACKUP'));
  }
});

test('folded spellings of hooks-backup land on the same verdict as the real name', (t) => {
  const { files, mousecrew, workspace } = mousecrewFixture(t);
  fs.writeFileSync(path.join(mousecrew, 'hooks-backup', 'credentials.json'), '{}');
  const readOrRefused = (relative) => {
    try {
      return files.read('workspace:one', relative).content;
    } catch (error) {
      return error.code;
    }
  };
  if (!caseInsensitiveVolume(workspace)) {
    for (const relative of [`.mousecrew/hookſ-backup/${BACKUP_NAME}`, `.mouſecrew/hooks-backup/${BACKUP_NAME}`,
        '.mousecrew/hooks-backup/credentialſ.json']) {
      const answer = readOrRefused(relative);
      assert.ok(answer === 'path_not_found' || answer === 'protected_path', `${relative} → ${answer}`);
    }
    return;
  }

  // APFS folds ſ→s; NTFS keeps that spelling distinct from the canonical name.
  for (const relative of [`.mousecrew/hookſ-backup/${BACKUP_NAME}`, `.mouſecrew/hooks-backup/${BACKUP_NAME}`]) {
    assert.equal(readOrRefused(relative), process.platform === 'win32' ? 'path_not_found' : 'BACKUP-ONLY-WORD', relative);
  }
  const refused = process.platform === 'win32' ? /^(protected_path|path_not_found)$/ : /^protected_path$/;
  assert.match(readOrRefused('.mousecrew/hooks-backup/credentialſ.json'), refused);
});

test('a hooks-backup under a mis-cased .MOUSECREW on disk stays locked on every volume', (t) => {
  const { files, workspace } = fixture(t);
  const backups = path.join(workspace, '.MOUSECREW', 'hooks-backup');
  fs.mkdirSync(backups, { recursive: true });
  fs.writeFileSync(path.join(backups, BACKUP_NAME), 'MISCASED-ROOT-BACKUP');

  const relatives = ['.MOUSECREW/hooks-backup', `.MOUSECREW/hooks-backup/${BACKUP_NAME}`];
  if (caseInsensitiveVolume(workspace)) {
    relatives.push('.mousecrew/hooks-backup', `.mousecrew/hooks-backup/${BACKUP_NAME}`);
  }
  for (const relative of relatives) {
    for (const method of ['list', 'read']) {
      assert.throws(() => files[method]('workspace:one', relative), hasCode('protected_path'), `${method} ${relative}`);
    }
  }
});

test('a real HOOKS-BACKUP on a folding volume is not the released directory', (t) => {
  const { files, workspace } = fixture(t);
  if (!caseInsensitiveVolume(workspace)) return;   // a case-sensitive volume is covered by the case-variant test
  const mousecrew = path.join(workspace, '.mousecrew');
  fs.mkdirSync(path.join(mousecrew, 'HOOKS-BACKUP'), { recursive: true });
  fs.writeFileSync(path.join(mousecrew, 'HOOKS-BACKUP', BACKUP_NAME), 'MISCASED-BACKUP');

  // .mousecrew/hooks-backup names this same directory, but its real name is
  // HOOKS-BACKUP — verbatim different from the released name.
  for (const relative of ['.mousecrew/hooks-backup', `.mousecrew/hooks-backup/${BACKUP_NAME}`,
      `.mousecrew/HOOKS-BACKUP/${BACKUP_NAME}`]) {
    for (const method of ['list', 'read']) {
      assert.throws(() => files[method]('workspace:one', relative), hasCode('protected_path'), `${method} ${relative}`);
    }
  }
  assert.deepEqual(files.list('workspace:one', '.mousecrew').entries, []);
});

test('a .mousecrew nested inside hooks-backup stays protected', (t) => {
  const { files, mousecrew } = mousecrewFixture(t);
  const buried = path.join(mousecrew, 'hooks-backup', '.mousecrew', 'sessions');
  fs.mkdirSync(buried, { recursive: true });
  fs.writeFileSync(path.join(buried, 'n.txt'), 'NESTED-WORD');

  for (const method of ['list', 'read']) {
    assert.throws(() => files[method]('workspace:one', '.mousecrew/hooks-backup/.mousecrew'),
      hasCode('protected_path'), method);
  }
  assert.throws(() => files.read('workspace:one', '.mousecrew/hooks-backup/.mousecrew/sessions/n.txt'),
    hasCode('protected_path'));
  assert.equal(files.list('workspace:one', '.mousecrew/hooks-backup').entries
    .find(entry => entry.name === '.mousecrew').restricted, true);
});

test('hooks-backup under the projects and home roots stays locked — the exemption is workspace-only', (t) => {
  const { files, projects, home } = fixture(t);
  for (const dir of [projects, path.join(projects, 'someproject'), home]) {
    fs.mkdirSync(path.join(dir, '.mousecrew', 'hooks-backup'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.mousecrew', 'hooks-backup', BACKUP_NAME), 'ROOT-BACKUP');
  }
  for (const [location, relative] of [
    ['projects', '.mousecrew/hooks-backup'],
    ['projects', `.mousecrew/hooks-backup/${BACKUP_NAME}`],
    ['projects', `someproject/.mousecrew/hooks-backup/${BACKUP_NAME}`],
    ['home', '.mousecrew/hooks-backup'],
    ['home', `.mousecrew/hooks-backup/${BACKUP_NAME}`],
  ]) {
    for (const method of ['list', 'read']) {
      assert.throws(() => files[method](location, relative),
        hasCode('protected_path'), `${method} ${location}:${relative}`);
    }
  }
});

test('traversal out of hooks-backup stays refused', (t) => {
  const { files } = mousecrewFixture(t);
  for (const method of ['list', 'read']) {
    assert.throws(() => files[method]('workspace:one', '.mousecrew/hooks-backup/../sessions/s.json'),
      error => error && (error.code === 'outside_root' || error.code === 'protected_path'), method);
    assert.throws(() => files[method]('workspace:one', '.mousecrew/hooks-backup/%2e%2e/sessions/s.json'),
      error => error && ['outside_root', 'protected_path', 'path_not_found'].includes(error.code), method);
  }
});

test('an unreadable hooks-backup is a safe 403, never its contents', (t) => {
  const { files, mousecrew } = mousecrewFixture(t);
  const backups = path.join(mousecrew, 'hooks-backup');
  perms.restrict(backups, 0o000);
  const safeDenied = (error) => {
    assert.equal(error.code, 'permission_denied');
    assert.equal(error.statusCode, 403);
    assertNoServerPath(error, [backups]);
    return true;
  };
  try {
    assert.throws(() => files.read('workspace:one', `.mousecrew/hooks-backup/${BACKUP_NAME}`), safeDenied);
    assert.throws(() => files.list('workspace:one', '.mousecrew/hooks-backup'), safeDenied);
  } finally {
    perms.allow(backups, 0o700);
  }
});

test('an entry shows the same verdict its read gets when casing splits them', (t) => {
  const base = fixture(t);
  const { files } = base;
  const workspace = base.workspace;
  fs.mkdirSync(path.join(workspace, 'docs'));
  fs.writeFileSync(path.join(workspace, 'docs', 'n.md'), 'DOC-WORD');

  // On case-insensitive APFS, the read refuses this root spelling;
  // the entry must stay locked too.
  if (!caseInsensitiveVolume(workspace)) return;   // impossible on a case-sensitive volume
  fs.symlinkSync(`../${path.basename(workspace).toUpperCase()}/docs`,
    path.join(workspace, 'up-mis-docs'), 'dir');
  assert.equal(files.list('workspace:one').entries
    .find(item => item.name === 'up-mis-docs').restricted, process.platform !== 'win32');
  if (process.platform === 'win32') {
    assert.equal(files.read('workspace:one', 'up-mis-docs/n.md').content, 'DOC-WORD');
  } else {
    assert.throws(() => files.read('workspace:one', 'up-mis-docs/n.md'),
      hasCode('outside_root'));
  }

  // a configured workDir whose casing differs from disk: an absolute-path
  // link resolves differently for JS realpath than for .native — same verdict
  const miscased = path.join(path.dirname(workspace), path.basename(workspace).toUpperCase());
  fs.symlinkSync(path.join(workspace, 'docs'), path.join(workspace, 'abs-docs'), 'dir');
  const files2 = new FileBrowser({
    getWorkspaces: () => [{ id: 'one', displayName: 'One', workDir: miscased }],
    projectsDir: base.projects, homeDir: base.home,
  });
  assert.equal(files2.list('workspace:one').entries
    .find(item => item.name === 'abs-docs').restricted, process.platform !== 'win32');
  if (process.platform === 'win32') {
    assert.equal(files2.read('workspace:one', 'abs-docs/n.md').content, 'DOC-WORD');
  } else {
    assert.throws(() => files2.read('workspace:one', 'abs-docs/n.md'),
      hasCode('outside_root'));
  }
});

test('a link whose literal .. crosses another link does not break the listing', (t) => {
  const { files, workspace } = fixture(t);
  // sl -> ../sub resolves on disk; lex -> sl/../notes.md only fails under
  // JS realpath, which reads the .. literally (lexdir/notes.md). The entry
  // carries the read verdict (locked, read 404s) — it must not 500 the list.
  fs.mkdirSync(path.join(workspace, 'lexdir'));
  fs.mkdirSync(path.join(workspace, 'sub'));
  // the real target must exist so .native converges and the JS question is
  // what diverges: the kernel resolves `sl/../notes.md` through the link
  // (workspace/notes.md — exists), JS realpath reads the .. literally
  // (lexdir/notes.md — does not). Without the ENOENT catch this entry
  // would crash the whole listing.
  fs.writeFileSync(path.join(workspace, 'notes.md'), 'LEXDIR-TOP-NOTES');
  fs.writeFileSync(path.join(workspace, 'lexdir', 'ok.md'), 'LEXDIR-OK-WORD');
  fs.symlinkSync('../sub', path.join(workspace, 'lexdir', 'sl'), 'dir');
  fs.symlinkSync('sl/../notes.md', path.join(workspace, 'lexdir', 'lex'), 'file');

  const entries = files.list('workspace:one', 'lexdir').entries;
  assert.deepEqual(entries.map(item => item.name).sort(), ['lex', 'ok.md', 'sl'],
    'the list answers 200 with every entry');
  assert.equal(entries.find(item => item.name === 'lex').restricted, true,
    'the entry carries the read verdict (JS realpath misses)');
  assert.equal(files.read('workspace:one', 'lexdir/ok.md').content, 'LEXDIR-OK-WORD');
  assert.throws(() => files.read('workspace:one', 'lexdir/lex'), hasCode('path_not_found'));
});

test('a mis-cased workDir spelling lists links and plain entries with their read verdicts', (t) => {
  const base = fixture(t);
  const { workspace } = base;
  if (!caseInsensitiveVolume(workspace)) return;   // a mis-cased config names a different object here
  fs.mkdirSync(path.join(workspace, 'docs'));
  fs.writeFileSync(path.join(workspace, 'docs', 'n.md'), 'DOC-WORD');
  fs.writeFileSync(path.join(workspace, 'notes.md'), 'NOTES-WORD');
  fs.mkdirSync(path.join(workspace, '.mousecrew', 'handoff', 'win1'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.mousecrew', 'handoff', 'win1', 'x.md'), 'HANDOFF-WORD');
  fs.symlinkSync('docs', path.join(workspace, 'l-plain'), 'dir');
  fs.symlinkSync('.mousecrew/handoff', path.join(workspace, 'a-handoff'), 'dir');

  const miscased = path.join(path.dirname(workspace), path.basename(workspace).toUpperCase());
  const files = new FileBrowser({
    getWorkspaces: () => [{ id: 'one', displayName: 'One', workDir: miscased }],
    projectsDir: base.projects, homeDir: base.home,
  });
  // the JS-outside question asks the spelled path — links inside the root
  // stay open like their reads do, and plain entries never run it
  const entries = files.list('workspace:one').entries;
  for (const name of ['l-plain', 'a-handoff', 'docs', 'notes.md', '.mousecrew']) {
    assert.equal(entries.find(item => item.name === name).restricted, false, name);
  }
  assert.equal(files.read('workspace:one', 'l-plain/n.md').content, 'DOC-WORD');
  assert.equal(files.read('workspace:one', 'a-handoff/win1/x.md').content, 'HANDOFF-WORD');
});

test('a .mousecrew link whose target is spelled in the wrong case still locks its real tree', (t) => {
  const { files, workspace } = fixture(t);
  if (!caseInsensitiveVolume(workspace)) return;   // a mis-cased target names a different object here
  // .mousecrew -> STORE with only `store` on disk: the catalog resolution
  // converges on the real directory, so the protected root must too —
  // a JS-spelling protected root would leave store/ unlocked
  fs.mkdirSync(path.join(workspace, 'store', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'store', 'sessions', 's.json'), 'S');
  fs.symlinkSync('STORE', path.join(workspace, '.mousecrew'), 'dir');
  assert.throws(() => files.read('workspace:one', 'store/sessions/s.json'),
    hasCode('protected_path'));
});

test('viewable handoff reads keep the template rules: no server path in errors', (t) => {
  const { files, mousecrew } = mousecrewFixture(t);

  const locked = path.join(mousecrew, 'handoff', 'win1', 'locked.md');
  fs.writeFileSync(locked, 'locked');
  perms.restrict(locked, 0o000);
  try {
    assert.throws(
      () => files.read('workspace:one', '.mousecrew/handoff/win1/locked.md'),
      (error) => {
        assert.equal(error.code, 'permission_denied');
        assert.equal(error.statusCode, 403);
        assertNoServerPath(error, [mousecrew]);
        return true;
      },
    );
  } finally {
    perms.allow(locked, 0o600);
  }

  const vanished = path.join(mousecrew, 'handoff', 'win1', 'vanished.md');
  fs.writeFileSync(vanished, 'gone');
  const canonical = fs.realpathSync(vanished);
  const originalOpenSync = fs.openSync;
  let swapped = false;
  fs.openSync = (file, flags, mode) => {
    if (!swapped && file === canonical) {
      swapped = true;
      fs.unlinkSync(vanished);
    }
    return originalOpenSync(file, flags, mode);
  };
  try {
    assert.throws(
      () => files.read('workspace:one', '.mousecrew/handoff/win1/vanished.md'),
      (error) => {
        assert.equal(error.code, 'path_not_found');
        assert.equal(error.statusCode, 404);
        assertNoServerPath(error, [mousecrew]);
        return true;
      },
    );
    assert.equal(swapped, true);
  } finally {
    fs.openSync = originalOpenSync;
  }
});

// Windows 的文件系统里造不出 FIFO，而这两条测的「卡住」只在 POSIX 上会发生。
const NO_FIFO = process.platform === 'win32'
  ? 'Windows 上造不出 FIFO，读 FIFO 会不会卡住这件事只在 POSIX 上存在'
  : false;

test('a FIFO without a writer returns not_file without blocking the main thread', { skip: NO_FIFO }, async (t) => {
  const { files, workspace } = fixture(t);
  const fifo = path.join(workspace, 'pipe');
  execFileSync('/usr/bin/mkfifo', [fifo]);
  const worker = await delayedFifoWriter(fifo);

  try {
    const began = Date.now();
    assert.throws(() => files.read('workspace:one', 'pipe'), hasCode('not_file'));
    assert.ok(Date.now() - began < 200, 'FIFO read blocked before rejecting its type');
  } finally {
    await worker.terminate();
  }
});

test('a regular path replaced by a FIFO during open still cannot block', { skip: NO_FIFO }, async (t) => {
  const { files, workspace } = fixture(t);
  const target = path.join(workspace, 'replaced.txt');
  fs.writeFileSync(target, 'regular before open');
  const canonicalTarget = fs.realpathSync(target);
  const worker = await delayedFifoWriter(target);
  const originalOpenSync = fs.openSync;
  let replaced = false;
  fs.openSync = (file, flags, mode) => {
    if (!replaced && file === canonicalTarget) {
      replaced = true;
      fs.renameSync(target, `${target}.regular`);
      execFileSync('/usr/bin/mkfifo', [target]);
    }
    return originalOpenSync(file, flags, mode);
  };

  try {
    const began = Date.now();
    assert.throws(() => files.read('workspace:one', 'replaced.txt'), hasCode('not_file'));
    assert.ok(Date.now() - began < 200, 'replacement FIFO blocked during open');
    assert.equal(replaced, true);
  } finally {
    fs.openSync = originalOpenSync;
    await worker.terminate();
  }
});

test('a file replaced during open cannot escape the root or enter .mousecrew', (t) => {
  const { files, root, workspace } = fixture(t);
  const originalOpenSync = fs.openSync;

  for (const mode of ['outside-file', 'protected-file', 'outside-parent']) {
    const directory = path.join(workspace, mode);
    const outside = path.join(root, `${mode}-outside`);
    fs.mkdirSync(directory);
    fs.mkdirSync(outside);
    const target = path.join(directory, 'preview.txt');
    fs.writeFileSync(target, 'allowed');
    const forbidden = mode === 'protected-file'
      ? path.join(workspace, '.mousecrew', `${mode}.txt`)
      : path.join(outside, 'preview.txt');
    fs.mkdirSync(path.dirname(forbidden), { recursive: true });
    fs.writeFileSync(forbidden, `forbidden-${mode}`);
    const canonicalTarget = fs.realpathSync(target);
    let replaced = false;
    fs.openSync = (file, flags, permissions) => {
      if (!replaced && file === canonicalTarget) {
        replaced = true;
        if (mode === 'outside-parent') {
          fs.renameSync(directory, `${directory}-original`);
          fs.symlinkSync(outside, directory, 'dir');
        } else {
          fs.renameSync(target, `${target}.original`);
          fs.symlinkSync(forbidden, target);
        }
      }
      const descriptor = originalOpenSync(file, flags, permissions);
      if (mode === 'outside-file') {
        fs.unlinkSync(target);
        fs.renameSync(`${target}.original`, target);
      }
      return descriptor;
    };

    try {
      const code = mode === 'outside-file'
        ? 'path_changed'
        : mode === 'protected-file' ? 'protected_path' : 'outside_root';
      assert.throws(
        () => files.read('workspace:one', `${mode}/preview.txt`),
        hasCode(code),
      );
      assert.equal(replaced, true);
    } finally {
      fs.openSync = originalOpenSync;
    }
  }
});

test('a directory replaced while it is opened cannot be listed outside the root', (t) => {
  const { files, root, workspace } = fixture(t);
  const directory = path.join(workspace, 'docs');
  const outside = path.join(root, 'outside-directory');
  fs.mkdirSync(directory);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(directory, 'allowed.txt'), 'allowed');
  fs.writeFileSync(path.join(outside, 'forbidden.txt'), 'forbidden');
  const canonicalDirectory = fs.realpathSync(directory);
  const originalReaddirSync = fs.readdirSync;
  const originalSpawnSync = childProcess.spawnSync;
  let replaced = false;
  const replace = file => {
    if (!replaced && file === canonicalDirectory) {
      replaced = true;
      fs.renameSync(directory, `${directory}-original`);
      fs.symlinkSync(outside, directory, 'dir');
    }
  };
  fs.readdirSync = (file, options) => {
    replace(file);
    return originalReaddirSync(file, options);
  };
  childProcess.spawnSync = (command, args, options) => {
    replace(options?.cwd);
    const result = originalSpawnSync(command, args, options);
    fs.unlinkSync(directory);
    fs.renameSync(`${directory}-original`, directory);
    return result;
  };

  try {
    assert.throws(() => files.list('workspace:one', 'docs'), hasCode('path_changed'));
    assert.equal(replaced, true);
  } finally {
    fs.readdirSync = originalReaddirSync;
    childProcess.spawnSync = originalSpawnSync;
  }
});

test('large text returns only its opening bytes with exact size accounting', (t) => {
  const { files, workspace } = fixture(t);
  const content = `${'x'.repeat(FileBrowser.LIMITS.readBytes)}tail`;
  fs.writeFileSync(path.join(workspace, 'large.log'), content);

  const read = files.read('workspace:one', 'large.log');

  assert.equal(read.type, 'text');
  assert.equal(read.content, 'x'.repeat(FileBrowser.LIMITS.readBytes));
  assert.equal(read.size, Buffer.byteLength(content));
  assert.equal(read.returnedBytes, FileBrowser.LIMITS.readBytes);
  assert.equal(read.truncated, true);
});

test('images return their original bytes and detected type while binary files return no content', (t) => {
  const { files, workspace } = fixture(t);
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('picture-bytes')]);
  fs.writeFileSync(path.join(workspace, 'picture.unknown'), png);
  const binary = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]);
  fs.writeFileSync(path.join(workspace, 'report.pdf'), binary);

  const image = files.read('workspace:one', 'picture.unknown');
  assert.equal(image.type, 'image');
  assert.equal(image.mimeType, 'image/png');
  assert.deepEqual(Buffer.from(image.content, 'base64'), png);

  const report = files.read('workspace:one', 'report.pdf');
  assert.equal(report.type, 'binary');
  assert.equal(report.mimeType, 'application/pdf');
  assert.equal(report.size, binary.length);
  assert.equal(Object.hasOwn(report, 'content'), false);
});

test('a 2,000-entry directory returns the first bounded sorted page and exact counts', (t) => {
  const { files, workspace } = fixture(t);
  const crowded = path.join(workspace, 'crowded');
  fs.mkdirSync(crowded);
  for (let index = 1999; index >= 0; index -= 1) {
    fs.writeFileSync(path.join(crowded, `file-${String(index).padStart(4, '0')}.txt`), 'x');
  }

  const listed = files.list('workspace:one', 'crowded');

  assert.equal(listed.total, 2000);
  assert.equal(listed.returned, FileBrowser.LIMITS.listEntries);
  assert.equal(listed.truncated, true);
  assert.equal(listed.entries[0].name, 'file-0000.txt');
  assert.equal(listed.entries.at(-1).name, 'file-0199.txt');
});

test('missing locations, missing paths and wrong path kinds have distinct failures', (t) => {
  const { files, workspace } = fixture(t);
  fs.writeFileSync(path.join(workspace, 'file.txt'), 'text');
  fs.mkdirSync(path.join(workspace, 'directory'));

  assert.throws(() => files.list('workspace:missing'), hasCode('location_not_found'));
  assert.throws(() => files.list('workspace:one', 'missing'), hasCode('path_not_found'));
  assert.throws(() => files.list('workspace:one', 'file.txt'), hasCode('not_directory'));
  assert.throws(() => files.read('workspace:one', 'directory'), hasCode('not_file'));
});

test('readImage serves all four image types byte-identical, beyond the 256 KiB preview limit', (t) => {
  const { files, workspace } = fixture(t);
  const samples = {
    'picture.png': Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(300 * 1024, 0x5a)]),
    'photo.jpg': Buffer.concat([Buffer.from('ffd8ff', 'hex'), Buffer.from('jpeg-body')]),
    'anim.gif': Buffer.concat([Buffer.from('GIF89a'), Buffer.from('gif-body')]),
    'icon.webp': Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x10, 0x00, 0x00, 0x00]), Buffer.from('WEBP'), Buffer.from('webp-body')]),
  };
  const mimes = { 'picture.png': 'image/png', 'photo.jpg': 'image/jpeg', 'anim.gif': 'image/gif', 'icon.webp': 'image/webp' };
  for (const [name, bytes] of Object.entries(samples)) {
    fs.writeFileSync(path.join(workspace, name), bytes);
    const image = files.readImage('workspace:one', name);
    assert.equal(image.mimeType, mimes[name]);
    assert.equal(image.size, bytes.length);
    assert.ok(image.bytes.equals(bytes), `${name} bytes must be identical`);
  }
  assert.ok(samples['picture.png'].length > FileBrowser.LIMITS.readBytes);
});

test('readImage refuses non-images and files past the 20 MB limit, serves one exactly at it', (t) => {
  const { files, workspace } = fixture(t);
  fs.writeFileSync(path.join(workspace, 'text.png'), 'definitely not an image');
  fs.writeFileSync(path.join(workspace, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  const limit = FileBrowser.LIMITS.imageBytes;
  const exact = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(limit - 8, 0x11)]);
  fs.writeFileSync(path.join(workspace, 'exact.png'), exact);
  const over = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(limit + 1 - 8, 0x22)]);
  fs.writeFileSync(path.join(workspace, 'over.png'), over);

  assert.throws(() => files.readImage('workspace:one', 'text.png'), hasCode('not_image'));
  assert.throws(() => files.readImage('workspace:one', 'icon.svg'), hasCode('not_image'));
  assert.throws(
    () => files.readImage('workspace:one', 'over.png'),
    error => error && error.code === 'too_large' && error.statusCode === 413
      && error.message.includes(String(limit)) && error.message.includes(String(over.length)),
  );
  const served = files.readImage('workspace:one', 'exact.png');
  assert.equal(served.bytes.length, limit);
  assert.ok(served.bytes.equals(exact));
});

test('readImage stays inside the same boundary checks as read', (t) => {
  const { files, root, workspace } = fixture(t);
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('x')]);
  fs.writeFileSync(path.join(workspace, 'ok.png'), png);
  fs.mkdirSync(path.join(workspace, '.mousecrew'));
  fs.writeFileSync(path.join(workspace, '.mousecrew', 'secret.png'), png);
  const outside = path.join(root, 'outside.png');
  fs.writeFileSync(outside, png);
  fs.symlinkSync(outside, path.join(workspace, 'leak.png'));

  assert.throws(() => files.readImage('workspace:one', '.mousecrew/secret.png'), hasCode('protected_path'));
  assert.throws(() => files.readImage('workspace:one', '../outside.png'), hasCode('outside_root'));
  assert.throws(() => files.readImage('workspace:one', 'leak.png'), hasCode('outside_root'));
  assert.throws(() => files.readImage('workspace:nope', 'ok.png'), hasCode('location_not_found'));
});

test('readImage refuses when the path is swapped for a symlink during open', (t) => {
  const { files, root, workspace } = fixture(t);
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('allowed')]);
  const originalOpenSync = fs.openSync;

  for (const mode of ['outside-file', 'protected-file', 'outside-parent']) {
    const directory = path.join(workspace, mode);
    const outside = path.join(root, `${mode}-outside`);
    fs.mkdirSync(directory);
    fs.mkdirSync(outside);
    const target = path.join(directory, 'picture.png');
    fs.writeFileSync(target, png);
    const forbidden = mode === 'protected-file'
      ? path.join(workspace, '.mousecrew', `${mode}.png`)
      : path.join(outside, 'picture.png');
    fs.mkdirSync(path.dirname(forbidden), { recursive: true });
    fs.writeFileSync(forbidden, Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from(`forbidden-${mode}`)]));
    const canonicalTarget = fs.realpathSync(target);
    let replaced = false;
    fs.openSync = (file, flags, permissions) => {
      if (!replaced && file === canonicalTarget) {
        replaced = true;
        if (mode === 'outside-parent') {
          fs.renameSync(directory, `${directory}-original`);
          fs.symlinkSync(outside, directory, 'dir');
        } else {
          fs.renameSync(target, `${target}.original`);
          fs.symlinkSync(forbidden, target);
        }
      }
      const descriptor = originalOpenSync(file, flags, permissions);
      if (mode === 'outside-file') {
        fs.unlinkSync(target);
        fs.renameSync(`${target}.original`, target);
      }
      return descriptor;
    };

    try {
      const code = mode === 'outside-file'
        ? 'path_changed'
        : mode === 'protected-file' ? 'protected_path' : 'outside_root';
      assert.throws(
        () => files.readImage('workspace:one', `${mode}/picture.png`),
        hasCode(code),
      );
      assert.equal(replaced, true);
    } finally {
      fs.openSync = originalOpenSync;
    }
  }
});

test('readImage fails instead of serving half an image when the file shrinks mid-read', (t) => {
  const { files, workspace } = fixture(t);
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(4096, 0x33)]);
  const target = path.join(workspace, 'shrinking.png');
  fs.writeFileSync(target, png);
  const originalReadSync = fs.readSync;
  let shrank = false;
  fs.readSync = (fd, buffer, offset, length, position) => {
    if (!shrank) {
      shrank = true;
      fs.truncateSync(target, 16); // fstat already happened; the next reads hit an early EOF
    }
    return originalReadSync(fd, buffer, offset, length, position);
  };
  try {
    assert.throws(
      () => files.readImage('workspace:one', 'shrinking.png'),
      error => error && error.code === 'file_changed' && error.statusCode === 409,
    );
    assert.equal(shrank, true);
  } finally {
    fs.readSync = originalReadSync;
  }
});

test('readImage serves bytes from the verified open even if the path is swapped before the read', (t) => {
  const { files, root, workspace } = fixture(t);
  const allowed = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('allowed-bytes')]);
  const forbidden = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('forbidden-bytes')]);
  const target = path.join(workspace, 'swap-late.png');
  fs.writeFileSync(target, allowed);
  const forbiddenPath = path.join(root, 'forbidden-late.png');
  fs.writeFileSync(forbiddenPath, forbidden);
  // The swap happens between verification and any path-based reopen — the
  // window a reopen-by-path implementation would lose. A correct implementation
  // opens once and reads that descriptor, so the second open never happens and
  // the original bytes come back regardless.
  const canonicalTarget = fs.realpathSync(target);
  const originalOpenSync = fs.openSync;
  let openedOnce = false;
  let swapped = false;
  fs.openSync = (file, flags, permissions) => {
    if (file === canonicalTarget) {
      if (!openedOnce) {
        openedOnce = true;
      } else if (!swapped) {
        swapped = true;
        fs.unlinkSync(target);
        fs.symlinkSync(forbiddenPath, target);
      }
    }
    return originalOpenSync(file, flags, permissions);
  };
  try {
    const image = files.readImage('workspace:one', 'swap-late.png');
    assert.ok(image.bytes.equals(allowed), 'bytes must come from the verified open, not a reopened path');
    assert.equal(swapped, false, 'a correct implementation opens the path exactly once');
  } finally {
    fs.openSync = originalOpenSync;
  }
});

function assertNoServerPath(error, needles) {
  for (const needle of needles) {
    const variants = new Set([needle, fs.realpathSync(needle)].flatMap(value => [value, value.replaceAll('\\', '/'), value.replaceAll('/', '\\')]));
    for (const variant of variants) {
      assert.ok(!error.message.includes(variant), `error message must not contain ${variant}: ${error.message}`);
    }
  }
  assert.doesNotMatch(error.message, /[A-Za-z]:[\\/]/);
}

test('readImage translates raw fs failures to safe errors without server paths', (t) => {
  const { files, workspace } = fixture(t);
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('bytes')]);

  // missing file: statSync throws ENOENT
  assert.throws(
    () => files.readImage('workspace:one', 'missing.png'),
    (error) => {
      assert.equal(error.code, 'path_not_found');
      assert.equal(error.statusCode, 404);
      assertNoServerPath(error, [workspace]);
      return true;
    },
  );

  // unreadable file: the read is denied so openSync throws EACCES
  const locked = path.join(workspace, 'locked.png');
  fs.writeFileSync(locked, png);
  perms.restrict(locked, 0o000);
  try {
    assert.throws(
      () => files.readImage('workspace:one', 'locked.png'),
      (error) => {
        assert.equal(error.code, 'permission_denied');
        assert.equal(error.statusCode, 403);
        assertNoServerPath(error, [workspace]);
        return true;
      },
    );
  } finally {
    perms.allow(locked, 0o600);
  }

  // deleted between stat and open: raw ENOENT from openSync
  const target = path.join(workspace, 'vanishing.png');
  fs.writeFileSync(target, png);
  const canonicalTarget = fs.realpathSync(target);
  const originalOpenSync = fs.openSync;
  let unlinked = false;
  fs.openSync = (file, flags, permissions) => {
    if (!unlinked && file === canonicalTarget) {
      unlinked = true;
      fs.unlinkSync(target);
    }
    return originalOpenSync(file, flags, permissions);
  };
  try {
    assert.throws(
      () => files.readImage('workspace:one', 'vanishing.png'),
      (error) => {
        assert.equal(error.code, 'path_not_found');
        assert.equal(error.statusCode, 404);
        assertNoServerPath(error, [workspace]);
        return true;
      },
    );
    assert.equal(unlinked, true);
  } finally {
    fs.openSync = originalOpenSync;
  }
});

// --- disk / home：按路径读整盘；后台自己的秘密不给读 ---

test('disk and home locations read beyond workspaces, list directories, and stay unlisted', (t) => {
  const { root, files, home } = fixture(t);
  // 工位外、projects 外的普通文件：现有位置读不到（越界），disk / home 能读
  const elsewhere = path.join(root, 'elsewhere.txt');
  fs.writeFileSync(elsewhere, 'beyond every listed location');
  assert.throws(() => files.read('workspace:one', '../elsewhere.txt'), hasCode('outside_root'));
  assert.throws(() => files.read('projects', '../elsewhere.txt'), hasCode('outside_root'));

  const viaDisk = files.read(...diskTarget(elsewhere));
  assert.equal(viaDisk.content, 'beyond every listed location');
  assert.equal(viaDisk.location, diskTarget(elsewhere)[0]);

  fs.writeFileSync(path.join(home, 'notes.txt'), 'from the server home');
  const viaHome = files.read('home', 'notes.txt');
  assert.equal(viaHome.content, 'from the server home');

  const listing = files.list('home', '');
  assert.ok(listing.entries.some(entry => entry.name === 'notes.txt'));

  // 这两个位置不进文件页清单
  assert.deepEqual(files.locations().map(location => location.id), ['workspace:one', 'projects']);
});

test("the server's own secrets stay protected through every location and through symlinks", (t) => {
  const { root, home, workspace, workspaces, projects } = fixture(t);
  // 后台秘密：一个令牌文件（名字不在钥匙名单里，纯测路径级保护）+ 一个数据目录（里面库、附件、日志）
  const tokenFile = path.join(home, 'server.token');
  fs.writeFileSync(tokenFile, 'desktop-token');
  const dataDir = path.join(home, 'server-data');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'mousecrew.db'), 'db bytes');
  const secretFiles = new FileBrowser({
    getWorkspaces: () => workspaces, projectsDir: projects, homeDir: home,
    protectedPaths: [tokenFile, dataDir],
  });
  const protectedError = error => error && error.code === 'protected_path' && error.statusCode === 403;

  // 直读：令牌文件、数据目录里的文件，home 和 disk 两个位置都拦
  assert.throws(() => secretFiles.read('home', 'server.token'), protectedError);
  assert.throws(() => secretFiles.read('home', 'server-data/mousecrew.db'), protectedError);
  assert.throws(() => secretFiles.read(...diskTarget(tokenFile)), protectedError);
  assert.throws(() => secretFiles.read(...diskTarget(path.join(dataDir, 'mousecrew.db'))), protectedError);

  // 绕软链：home 里放指向秘密文件、指向数据目录里文件的软链，realpath 后一样拦
  fs.symlinkSync(tokenFile, path.join(home, 'leak-token.txt'));
  fs.symlinkSync(path.join(dataDir, 'mousecrew.db'), path.join(home, 'leak-db.txt'));
  assert.throws(() => secretFiles.read('home', 'leak-token.txt'), protectedError);
  assert.throws(() => secretFiles.read('home', 'leak-db.txt'), protectedError);

  // 数据目录本身列不出来；读图口子一样拦
  assert.throws(() => secretFiles.list('home', 'server-data'), protectedError);
  assert.throws(() => secretFiles.readImage('home', 'server.token'), protectedError);

  // 秘密文件连 open 都不该发生（resolve 阶段就拦，不是打开之后才拦）
  const originalOpenSync = fs.openSync;
  let opened = 0;
  fs.openSync = (...args) => { opened += 1; return originalOpenSync(...args); };
  try {
    assert.throws(() => secretFiles.read('home', 'server.token'), protectedError);
    assert.throws(() => secretFiles.read('home', 'server-data/mousecrew.db'), protectedError);
    assert.equal(opened, 0, 'protected server files are refused before any open');
  } finally { fs.openSync = originalOpenSync; }

  // 普通文件照旧能读（保护名单不误伤）
  fs.writeFileSync(path.join(workspace, 'normal.txt'), 'still readable');
  assert.equal(secretFiles.read('workspace:one', 'normal.txt').content, 'still readable');
});

test('.credentials.json is a protected filename everywhere', (t) => {
  const { files, workspace, home } = fixture(t);
  fs.writeFileSync(path.join(workspace, '.credentials.json'), '{}');
  fs.writeFileSync(path.join(home, '.credentials.json'), '{}');
  assert.throws(() => files.read('workspace:one', '.credentials.json'), hasCode('protected_path'));
  assert.throws(() => files.read('home', '.credentials.json'), hasCode('protected_path'));
});

test('raw fs failures stay free of server paths on read too', (t) => {
  const { files, workspace } = fixture(t);
  fs.writeFileSync(path.join(workspace, 'locked.txt'), 'no read permission');
  perms.restrict(path.join(workspace, 'locked.txt'), 0o000);
  try {
    assert.throws(
      () => files.read('workspace:one', 'locked.txt'),
      (error) => {
        assert.equal(error.code, 'permission_denied');
        assert.equal(error.statusCode, 403);
        assertNoServerPath(error, [workspace]);
        return true;
      },
    );
  } finally {
    perms.allow(path.join(workspace, 'locked.txt'), 0o600);
  }

  // 打开前被删：resolve 时还在，openSync 那一刻被 rename 走——open 抛 ENOENT（消息原本带路径）
  const target = path.join(workspace, 'vanished.txt');
  fs.writeFileSync(target, 'gone before open');
  const canonicalTarget = fs.realpathSync(target);
  const originalOpenSync = fs.openSync;
  let swapped = false;
  fs.openSync = (file, flags, mode) => {
    if (!swapped && file === canonicalTarget) {
      swapped = true;
      fs.renameSync(target, `${target}.gone`);
    }
    return originalOpenSync(file, flags, mode);
  };
  try {
    assert.throws(
      () => files.read('workspace:one', 'vanished.txt'),
      (error) => {
        assert.equal(error.code, 'path_not_found');
        assert.equal(error.statusCode, 404);
        assertNoServerPath(error, [workspace]);
        return true;
      },
    );
    assert.equal(swapped, true);
  } finally {
    fs.openSync = originalOpenSync;
  }
});

test("secret protection keeps up when the secret is created after boot inside a symlinked parent", (t) => {
  const { root, home, workspaces, projects } = fixture(t);
  // 父目录是软链（指向 home 内别处的真实目录，不越出 home 边界），配置的秘密路径穿过它，
  // 且构造时文件还不存在（启动时快照记不到它的 realpath）
  const realDir = path.join(home, 'real-secret-dir');
  fs.mkdirSync(realDir);
  fs.symlinkSync(realDir, path.join(home, 'linked-dir'));
  const secretThroughLink = path.join(home, 'linked-dir', 'phone-keys.json');
  const secretFiles = new FileBrowser({
    getWorkspaces: () => workspaces, projectsDir: projects, homeDir: home,
    protectedPaths: [secretThroughLink],
  });
  // 构造之后秘密才生成
  fs.writeFileSync(secretThroughLink, 'fake-phone-key');
  const protectedError = error => error && error.code === 'protected_path' && error.statusCode === 403;
  // 两个入口都拦：穿过软链的写法、realpath 之后的真实写法
  assert.throws(() => secretFiles.read('home', 'linked-dir/phone-keys.json'), protectedError);
  const realTarget = fs.realpathSync(secretThroughLink);
  assert.throws(() => secretFiles.read(...diskTarget(realTarget)), protectedError);
});

test('secret protection follows a symlink whose target changes after boot, and lets the old target go', (t) => {
  const { root, home, workspaces, projects } = fixture(t);
  const targetA = path.join(root, 'token-a');
  const targetB = path.join(root, 'token-b');
  fs.writeFileSync(targetA, 'token-a');
  fs.writeFileSync(targetB, 'token-b');
  const link = path.join(home, 'auth.token');
  fs.symlinkSync(targetA, link);
  const secretFiles = new FileBrowser({
    getWorkspaces: () => workspaces, projectsDir: projects, homeDir: home,
    protectedPaths: [link],
  });
  const protectedError = error => error && error.code === 'protected_path' && error.statusCode === 403;
  assert.throws(() => secretFiles.read(...diskTarget(fs.realpathSync(targetA))), protectedError);
  // 构造后软链换目标：保护对齐当前有效位置——新目标拦，旧目标不再是秘密
  fs.rmSync(link);
  fs.symlinkSync(targetB, link);
  assert.throws(() => secretFiles.read(...diskTarget(fs.realpathSync(targetB))), protectedError);
  assert.equal(secretFiles.read(...diskTarget(fs.realpathSync(targetA))).content, 'token-a');
});

test('checkHtml really opens the file: chmod 000 fails at issue time with a safe error', (t) => {
  const { files, workspace } = fixture(t);
  const locked = path.join(workspace, 'locked.html');
  fs.writeFileSync(locked, '<!doctype html>');
  perms.restrict(locked, 0o000);
  try {
    assert.throws(
      () => files.checkHtml('workspace:one', 'locked.html'),
      (error) => {
        assert.equal(error.code, 'permission_denied');
        assert.equal(error.statusCode, 403);
        assertNoServerPath(error, [workspace]);
        return true;
      },
    );
  } finally {
    perms.allow(locked, 0o600);
  }
});

test('read and list translate a permission-denied parent directory to a safe 403, not a 500 with the path', (t) => {
  const { files, workspace } = fixture(t);
  const lockedDir = path.join(workspace, 'locked-dir');
  fs.mkdirSync(lockedDir);
  fs.writeFileSync(path.join(lockedDir, 'inner.txt'), 'inside');
  perms.restrict(lockedDir, 0o000);
  const safeDenied = (error) => {
    assert.equal(error.code, 'permission_denied');
    assert.equal(error.statusCode, 403);
    assertNoServerPath(error, [lockedDir]);
    return true;
  };
  try {
    assert.throws(() => files.read('workspace:one', 'locked-dir/inner.txt'), safeDenied);
    assert.throws(() => files.list('workspace:one', 'locked-dir'), safeDenied);
  } finally {
    perms.allow(lockedDir, 0o700);
  }
});

test('a listing child killed by a signal stays a 500 even when its stdout carries an errno', (t) => {
  const { files, workspace } = fixture(t);
  fs.mkdirSync(path.join(workspace, 'docs'));
  const originalSpawnSync = childProcess.spawnSync;
  const childResult = signal => ({
    status: null,
    signal,
    stdout: '{"failure":{"step":"cwd-readdir","code":"EPERM"}}',
    stderr: '',
  });
  const listing = () => {
    childProcess.spawnSync = () => childResult('SIGTERM');
    try {
      assert.throws(() => files.list('workspace:one', 'docs'), (error) => {
        assert.equal(error.code, 'read_failed');
        assert.equal(error.statusCode, 500);
        assertNoServerPath(error, [workspace]);
        return true;
      });
    } finally {
      childProcess.spawnSync = originalSpawnSync;
    }
  };
  listing();
  // 同一个 shape 换成正常失败退出（码 1、没有信号）就是子进程自己报的码，照常翻成 403。
  childProcess.spawnSync = () => ({ status: 1, signal: null, stdout: '{"failure":{"step":"cwd-readdir","code":"EPERM"}}', stderr: '' });
  try {
    assert.throws(() => files.list('workspace:one', 'docs'), (error) => {
      assert.equal(error.code, 'permission_denied');
      assert.equal(error.statusCode, 403);
      return true;
    });
  } finally {
    childProcess.spawnSync = originalSpawnSync;
  }
});

test('listing a directory that can be entered but not listed answers 403 without server paths', (t) => {
  const { files, workspace } = fixture(t);
  const unreadable = path.join(workspace, 'unreadable');
  fs.mkdirSync(unreadable);
  fs.writeFileSync(path.join(unreadable, 'inner.txt'), 'inside');
  // 0o111 进得去、列不出：POSIX 上子进程 chdir 成功、读目录撞 EACCES；
  // Windows 上夹具给目录拒 RD,X。两种都是「子进程列不出」，不是 spawn 失败。
  perms.restrict(unreadable, 0o111);
  const safeDenied = (error) => {
    assert.equal(error.code, 'permission_denied');
    assert.equal(error.statusCode, 403);
    assertNoServerPath(error, [unreadable]);
    return true;
  };
  try {
    assert.throws(() => files.list('workspace:one', 'unreadable'), safeDenied);
  } finally {
    perms.allow(unreadable, 0o700);
  }
});

function windowsFixture(t) {
  const base = fixture(t), tokenFile = path.join(base.workspace, 'server.token'), dataDir = path.join(base.workspace, 'server-data');
  const files = new FileBrowser({ getWorkspaces: () => base.workspaces, projectsDir: base.projects, homeDir: base.workspace, protectedPaths: [tokenFile, dataDir] });
  const targets = requested => [['workspace:one', requested], ['home', requested], diskTarget(path.join(base.workspace, requested))];
  return { ...base, files, tokenFile, dataDir, targets };
}

function assertCredentialUnopened(files, args) {
  const originalOpen = fs.openSync; let opened = false;
  fs.openSync = (...values) => { opened = true; return originalOpen(...values); };
  try {
    assert.throws(() => files.read(...args), error => error.statusCode === 404 || error.statusCode === 403 && error.code === 'protected_path', args.join(' '));
    assert.equal(opened, false, 'credential aliases must be refused before opening the file');
  } finally { fs.openSync = originalOpen; }
}

const windowsOnly = { skip: process.platform !== 'win32' && 'native Windows filesystem case' };

function windowsFilesystem(volume) {
  const name = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[System.IO.DriveInfo]::new('${volume}').DriveFormat`], { encoding: 'utf8', timeout: 15000 }).trim();
  assert.ok(name, `${volume} must name its filesystem`);
  return `File System Name : ${name}`;
}

function skipWithoutShortNames(t, volume, filesystem) {
  let query;
  try {
    query = execFileSync('fsutil.exe', ['8dot3name', 'query', volume], { encoding: 'utf8', timeout: 5000 });
  } catch (error) {
    const said = `${error.stdout || ''}${error.stderr || ''}`.trim();
    // fsutil 要管理员：普通用户证明不了这块盘真关了 8.3，照实跳过
    if (!/access is denied|error 5\b|拒绝访问/i.test(said)) throw error;
    t.skip(`短名跟原名一样，fsutil 被拒、查不了这块盘关没关 8.3\n${filesystem}\n${said}`);
    return;
  }
  assert.match(query, /8dot3 name creation is disabled/i);
  t.skip(`这块盘 8.3 短名是关的\n${filesystem}\n${query}`);
}

test('Windows ordinary files keep full file-number precision through every open and numeric JSON sizes', windowsOnly, t => {
  const f = windowsFixture(t), content = '<!doctype html><p>ordinary</p>';
  let target, ino;
  for (let attempt = 0; attempt < 256; attempt++) {
    target = path.join(f.workspace, `ordinary-${attempt}.html`); fs.writeFileSync(target, content);
    ino = fs.statSync(target, { bigint: true }).ino;
    if (String(Number(ino)) !== String(ino)) break;
  }
  assert.notEqual(String(Number(ino)), String(ino), 'native fixture must exercise a file number distinguished by the identity comparison');
  t.diagnostic(`native file number ${ino}, Number ${Number(ino)}`);
  for (const args of f.targets(path.basename(target))) {
    const result = f.files.read(...args);
    assert.equal(result.content, content); assert.equal(result.size, Buffer.byteLength(content));
    assert.doesNotThrow(() => JSON.stringify(result));
    assert.equal(f.files.readWholeHtml(...args).bytes.toString(), content);
    assert.equal(f.files.checkHtml(...args).size, Buffer.byteLength(content));
  }
  assert.throws(() => f.files.read('disk', 'ordinary.html'), error => error.code === 'location_not_found' && error.statusCode === 404);
});

test('Windows invalid or absent drive locations remain location_not_found', windowsOnly, t => {
  const { files } = windowsFixture(t);
  for (const location of ['disk:', 'disk:CC', 'disk:1', 'disk:C:', 'disk:C/', 'disk://server/share']) {
    assert.throws(() => files.read(location, 'ordinary.txt'), error => error.code === 'location_not_found' && error.statusCode === 404, location);
  }
  const absent = 'ZYXWVUTSRQPONMLKJIHGFEDCBA'.split('').find(drive => !fs.existsSync(`${drive}:\\`));
  assert.ok(absent); assert.throws(() => files.read(`disk:${absent}`, 'ordinary.txt'), hasCode('location_not_found'));
});

for (const upperCase of [false, true]) test(`Windows server token and data stay protected through workspace, home and drive${upperCase ? ' with case aliases' : ''}`, windowsOnly, t => {
  const f = windowsFixture(t);
  fs.writeFileSync(f.tokenFile, 'fixture server token'); fs.mkdirSync(f.dataDir);
  fs.writeFileSync(path.join(f.dataDir, 'database.bin'), 'fixture database bytes');
  for (const requested of ['server.token', 'server-data/database.bin']) {
    for (const args of f.targets(upperCase ? requested.toUpperCase() : requested)) {
      assert.throws(() => f.files.read(...args), error => error.code === 'protected_path' && error.statusCode === 403, args.join(' '));
    }
  }
});

test('Windows server token default data stream is protected before opening through workspace home and drive', windowsOnly, async t => {
  const f = windowsFixture(t);
  fs.writeFileSync(f.tokenFile, 'fixture server token');
  for (const args of f.targets('server.token::$DATA')) {
    await t.test(args[0], () => assertCredentialUnopened(f.files, args));
  }
});

test('Windows server data default data stream stays protected through workspace home and drive', windowsOnly, async t => {
  const f = windowsFixture(t); fs.mkdirSync(f.dataDir);
  fs.writeFileSync(path.join(f.dataDir, 'database.bin'), 'fixture database bytes');
  for (const args of f.targets('server-data/database.bin::$DATA')) {
    await t.test(args[0], () => assert.throws(() => f.files.read(...args), error => error.code === 'protected_path' && error.statusCode === 403, args.join(' ')));
  }
});

test('Windows server token short name stays protected or records the volume disabled setting', windowsOnly, async t => {
  const f = windowsFixture(t), target = f.tokenFile;
  fs.writeFileSync(target, 'fixture server token');
  const volume = path.parse(target).root.slice(0, 2);
  const filesystem = windowsFilesystem(volume);
  t.diagnostic(filesystem);
  const started = Date.now();
  let short;
  try {
    short = execFileSync('cmd.exe', ['/d', '/s', '/c', `for %I in ("${target}") do @echo %~sI`], { encoding: 'utf8', timeout: 15000, windowsVerbatimArguments: true }).trim();
  } catch (error) {
    throw new Error(`short-name lookup failed after ${Date.now() - started}ms; stderr=${JSON.stringify(String(error.stderr || ''))}`, { cause: error });
  }
  assert.ok(short);
  if (path.basename(short).toLowerCase() === path.basename(target).toLowerCase()) { skipWithoutShortNames(t, volume, filesystem); return; }
  t.diagnostic(JSON.stringify({ short, real: fs.realpathSync.native(short) }));
  for (const args of f.targets(path.basename(short))) {
    await t.test(args[0], () => assertCredentialUnopened(f.files, args));
  }
});

for (const [spelling, alias] of [
  ['case', name => name.toUpperCase()], ['trailing dot', name => `${name}.`],
  ['trailing space', name => `${name} `], ['default data stream', name => `${name}::$DATA`],
]) test(`Windows credential ${spelling} aliases never reveal contents`, windowsOnly, t => {
  const f = windowsFixture(t);
  for (const name of ['auth.json', '.env', 'certificate.pem']) {
    fs.writeFileSync(path.join(f.workspace, name), 'fixture secret bytes');
    const requested = alias(name);
    try { t.diagnostic(JSON.stringify({ requested, real: fs.realpathSync.native(path.join(f.workspace, requested)) })); }
    catch (error) { t.diagnostic(`${requested}: native ${error.code}`); }
    for (const args of f.targets(requested)) assertCredentialUnopened(f.files, args);
  }
});

test('Windows 8.3 credential alias never reveals contents, or records the volume disabled setting', windowsOnly, t => {
  const f = windowsFixture(t), target = path.join(f.workspace, '.env');
  fs.writeFileSync(target, 'fixture secret bytes');
  const volume = path.parse(target).root.slice(0, 2);
  const filesystem = windowsFilesystem(volume);
  t.diagnostic(filesystem);
  const started = Date.now();
  let short;
  try {
    short = execFileSync('cmd.exe', ['/d', '/s', '/c', `for %I in ("${target}") do @echo %~sI`], { encoding: 'utf8', timeout: 15000, windowsVerbatimArguments: true }).trim();
  } catch (error) {
    throw new Error(`short-name lookup failed after ${Date.now() - started}ms; stderr=${JSON.stringify(String(error.stderr || ''))}`, { cause: error });
  }
  assert.ok(short);
  if (path.basename(short).toLowerCase() === path.basename(target).toLowerCase()) { skipWithoutShortNames(t, volume, filesystem); return; }
  t.diagnostic(JSON.stringify({ short, real: fs.realpathSync.native(short) }));
  for (const args of f.targets(path.basename(short))) assertCredentialUnopened(f.files, args);
});

for (const [shape, requested] of [
  ['absolute drive', 'C:/Windows/win.ini'], ['drive-relative', 'C:Windows/win.ini'],
  ['UNC', String.raw`\\server\share\x`], ['extended path', String.raw`\\?\C:\Windows\win.ini`],
  ['traversal', '../outside.txt'],
]) test(`Windows ${shape} requests cannot escape a selected location`, windowsOnly, t => {
  const f = windowsFixture(t);
  for (const location of ['workspace:one', 'home', diskTarget(f.workspace)[0]]) {
    assert.throws(() => f.files.read(location, requested), error => error.statusCode === 403 || error.statusCode === 404, `${location} ${requested}`);
  }
});

for (const type of ['dir', 'junction']) test(`Windows ${type} links stay inside the selected roots`, windowsOnly, t => {
  const f = windowsFixture(t), ownDrive = path.parse(f.workspace).root.toUpperCase();
  const outside = [path.join(process.env.SystemRoot, 'System32/kernel32.dll'), require.resolve('../src/lib/file-browser')]
    .find(file => path.parse(file).root.toUpperCase() !== ownDrive);
  assert.ok(outside, 'the escape fixture needs an existing file on another drive');
  const inside = path.join(f.workspace, 'inside'); fs.mkdirSync(inside);
  fs.writeFileSync(path.join(inside, 'note.md'), 'inside bytes');
  fs.symlinkSync(inside, path.join(f.workspace, 'inward'), type);
  fs.symlinkSync(path.dirname(outside), path.join(f.workspace, 'outward'), type);
  for (const args of f.targets('inward/note.md')) assert.equal(f.files.read(...args).content, 'inside bytes');
  for (const args of f.targets(`outward/${path.basename(outside)}`)) assert.throws(() => f.files.read(...args), error => error.statusCode === 403 && error.code === 'outside_root');
});

test('Windows CON NUL and COM1 requests are refused within three seconds without reading a device', windowsOnly, t => {
  const f = windowsFixture(t);
  const script = `const assert=require('node:assert'); const FileBrowser=require(process.argv[1]); const data=JSON.parse(process.argv[2]); const files=new FileBrowser({getWorkspaces:()=>[{id:'one',workDir:data.workspace}],projectsDir:data.projects,homeDir:data.workspace}); for(const args of data.targets) assert.throws(()=>files.read(...args),error=>[400,404].includes(error.statusCode),args.join(' ')); console.log('device requests refused');`;
  const result = execFileSync(process.execPath, ['-e', script, require.resolve('../src/lib/file-browser'), JSON.stringify({ workspace: f.workspace, projects: f.projects, targets: ['CON', 'NUL', 'COM1'].flatMap(f.targets) })], { encoding: 'utf8', timeout: 3000 });
  assert.equal(result.trim(), 'device requests refused');
});

test('Windows rename swap after opening remains path_changed in workspace home and drive reads', windowsOnly, t => {
  const f = windowsFixture(t), originalOpen = fs.openSync;
  for (const args of f.targets('swapped.txt')) {
    const target = path.join(f.workspace, 'swapped.txt'); fs.writeFileSync(target, 'first file');
    const real = fs.realpathSync(target); let swapped = false;
    fs.openSync = (file, ...rest) => {
      const descriptor = originalOpen(file, ...rest);
      if (!swapped && file === real) { swapped = true; fs.renameSync(target, `${target}.old`); fs.writeFileSync(target, 'replacement file'); }
      return descriptor;
    };
    try { assert.throws(() => f.files.read(...args), error => error.code === 'path_changed' && error.statusCode === 409); assert.equal(swapped, true); }
    finally { fs.openSync = originalOpen; fs.rmSync(`${target}.old`); }
  }
});

test('Windows native deletion before open returns a safe error with neither slash spelling of server paths', windowsOnly, t => {
  const f = windowsFixture(t), target = path.join(f.workspace, 'deleted.txt'); fs.writeFileSync(target, 'deleted bytes');
  const real = fs.realpathSync(target), originalOpen = fs.openSync; let deleted = false;
  fs.openSync = (file, ...rest) => { if (!deleted && file === real) { deleted = true; fs.unlinkSync(target); } return originalOpen(file, ...rest); };
  try {
    assert.throws(() => f.files.read('workspace:one', 'deleted.txt'), error => { assert.equal(error.code, 'path_not_found'); assertNoServerPath(error, [f.workspace]); return true; });
    assert.equal(deleted, true);
  } finally { fs.openSync = originalOpen; }
});

test('Windows native read denial returns a safe error with neither slash spelling of server paths', windowsOnly, t => {
  const f = windowsFixture(t), target = path.join(f.workspace, 'denied.txt'); fs.writeFileSync(target, 'denied bytes');
  perms.restrict(target, 0o000);
  try {
    assert.throws(() => f.files.read('workspace:one', 'denied.txt'), error => { assert.equal(error.code, 'permission_denied'); assertNoServerPath(error, [f.workspace]); return true; });
  } finally { perms.allow(target, 0o600); }
});

test('Windows native exclusive file lock returns a safe EBUSY refusal without server paths', windowsOnly, async t => {
  const f = windowsFixture(t), target = path.join(f.workspace, 'busy.txt'); fs.writeFileSync(target, 'busy bytes');
  const script = `$f=[IO.File]::Open('${target.replaceAll("'", "''")}',[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None); try { [Console]::WriteLine('locked'); [Console]::Out.Flush(); [Console]::In.ReadLine() | Out-Null } finally { $f.Dispose() }`;
  const child = childProcess.spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'exit'); let timer;
  try {
    const [ready] = await Promise.race([once(child.stdout, 'data'), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('exclusive-lock fixture did not become ready')), 4000); })]);
    clearTimeout(timer); assert.match(String(ready), /locked/);
    assert.throws(() => fs.openSync(target, 'r'), error => { t.diagnostic(`native exclusive lock ${error.code}`); return error.code === 'EBUSY'; });
    assert.throws(() => f.files.read('workspace:one', 'busy.txt'), error => { assert.equal(error.code, 'read_failed'); assert.equal(error.statusCode, 500); assertNoServerPath(error, [f.workspace]); return true; });
  } finally {
    clearTimeout(timer); child.stdin.end('\n');
    try { await Promise.race([exited, new Promise((_, reject) => { timer = setTimeout(() => { child.kill(); reject(new Error('exclusive-lock fixture did not exit')); }, 4000); })]); }
    finally { clearTimeout(timer); }
  }
});

// ── upload: 附件位置 ─────────────────────────────────────────────────────

function uploadFixture(t) {
  const base = fixture(t);
  // 窗口自己的工作目录（故意和工位根不一样：工位根是 workspace，窗口在 winWork）
  const winWork = path.join(base.root, 'win-work');
  const otherWork = path.join(base.root, 'other-work');
  fs.mkdirSync(winWork);
  fs.mkdirSync(otherWork);
  const dataDir = path.join(base.root, 'data');
  fs.mkdirSync(dataDir);
  const agents = [
    { id: 'one', displayName: 'One', transport: 'local', workDir: winWork },
    { id: 'other', displayName: 'Other', transport: 'local', workDir: otherWork },
    { id: 'remote', displayName: 'Remote', transport: 'ssh', workDir: null },
    { id: 'member-a', bridged: true },
    { id: 'member-b', bridged: true },
  ];
  const files = new FileBrowser({
    getWorkspaces: () => base.workspaces,
    projectsDir: base.projects,
    homeDir: base.home,
    protectedPaths: [dataDir],
    uploads: new UploadLocations({ getAgentConfigs: () => agents, groupUploadDir: dataDir }),
  });
  const makeUpload = (workDir, id, batch, name, content) => {
    fs.mkdirSync(path.join(workDir, '.mousecrew', 'uploads', id, batch), { recursive: true });
    fs.writeFileSync(path.join(workDir, '.mousecrew', 'uploads', id, batch, name), content);
    return path.join(DmAttachments.rootFor(workDir, id), batch, name);
  };
  return { ...base, files, winWork, otherWork, dataDir, makeUpload };
}

test('registered window upload locations read only their own home attachments', (t) => {
  const f = uploadFixture(t);
  const home = DmAttachments.homeDirectory(f.dataDir);
  fs.mkdirSync(home);
  const own = f.makeUpload(home, 'member-a', 'batch', 'own.txt', 'own home attachment');
  const other = f.makeUpload(home, 'member-b', 'batch', 'other.txt', 'other home attachment');
  assert.equal(f.files.read('upload:member-a', own).content, 'own home attachment');
  assert.equal(f.files.read('upload:member-b', other).content, 'other home attachment');
  assert.throws(() => f.files.read('upload:member-a', other), hasCode('outside_root'));
  assert.throws(() => f.files.read('upload:member-a', '../member-b/batch/other.txt'));
  fs.symlinkSync(other, path.join(path.dirname(own), 'outside.txt'));
  assert.throws(() => f.files.read('upload:member-a', 'batch/outside.txt'));
});

test('upload window location reads attachments by absolute or relative path and stays unlisted', (t) => {
  const f = uploadFixture(t);
  const mdPath = f.makeUpload(f.winWork, 'one', 'batch1', 'note.md', '# 只有这一句');
  const viaAbs = f.files.read('upload:one', mdPath);
  assert.equal(viaAbs.content, '# 只有这一句');
  assert.equal(viaAbs.location, 'upload:one');
  const viaRel = f.files.read('upload:one', 'batch1/note.md');
  assert.equal(viaRel.content, viaAbs.content);
  assert.equal(viaRel.path, viaAbs.path);
  // 列目录走通
  const listing = f.files.list('upload:one', '');
  assert.ok(listing.entries.some(entry => entry.name === 'batch1'));
  // 不进文件页清单
  assert.deepEqual(f.files.locations().map(location => location.id), ['workspace:one', 'projects']);
});

test('upload window root follows the window workDir, not the workspace root', (t) => {
  const f = uploadFixture(t);
  // 窗口 id 同时是工位 id（one），但根必须跟窗口的 workDir 走
  const mdPath = f.makeUpload(f.winWork, 'one', 'b1', 'note.md', '在窗口工作目录里');
  assert.equal(f.files.read('upload:one', mdPath).content, '在窗口工作目录里');
  assert.ok(!fs.existsSync(path.join(f.workspace, '.mousecrew', 'uploads', 'one')), 'workspace root must not hold the attachment');
});

test('upload:group reads group attachments while the data dir secrets stay refused', (t) => {
  const f = uploadFixture(t);
  const mdPath = f.makeUpload(f.dataDir, 'group', 'gb', 'g.md', '群里的附件');
  assert.equal(f.files.read('upload:group', mdPath).content, '群里的附件');
  assert.equal(f.files.read('upload:group', 'gb/g.md').content, '群里的附件');
  // 数据目录里的令牌：绝对路径、相对爬出，两种都拒；错误消息不泄绝对路径
  const tokenPath = path.join(f.dataDir, 'server.token');
  fs.writeFileSync(tokenPath, 'desktop-token');
  const outsideError = (error) => {
    assert.equal(error.code, 'outside_root');
    assert.equal(error.statusCode, 403);
    assert.ok(!error.message.includes(tokenPath), 'error must not leak the absolute path');
    assert.ok(!error.message.includes(f.dataDir), 'error must not leak the data dir');
    return true;
  };
  assert.throws(() => f.files.read('upload:group', tokenPath), outsideError);
  assert.throws(() => f.files.read('upload:group', '../../server.token'), outsideError);
  assert.throws(() => f.files.list('upload:group', '..'), outsideError);
});

test('upload locations refuse the four kinds of outside-root paths without leaking them', (t) => {
  const f = uploadFixture(t);
  const ownPath = f.makeUpload(f.winWork, 'one', 'batch1', 'note.md', 'own');
  const otherPath = f.makeUpload(f.otherWork, 'other', 'batch9', 'other.md', 'not yours');
  const plainWorkFile = path.join(f.winWork, 'plain.txt');
  fs.writeFileSync(plainWorkFile, 'a normal file in the work dir');
  const safe = (forbidden) => (error) => {
    assert.ok(error.statusCode === 403 || error.statusCode === 404, `expected refusal, got ${error.code}`);
    assert.ok(!error.message.includes(forbidden), `error leaks path: ${error.message}`);
    return true;
  };
  assert.throws(() => f.files.read('upload:one', '../plain.txt'), safe(f.winWork));
  assert.throws(() => f.files.read('upload:one', otherPath), safe(otherPath));
  assert.throws(() => f.files.read('upload:one', plainWorkFile), safe(plainWorkFile));
  assert.throws(() => f.files.read('upload:one', '/'), safe('/'));
  assert.ok(f.files.read('upload:one', ownPath).content === 'own');
});

test('disk, home and workspace locations still refuse attachment absolute paths', (t) => {
  const f = uploadFixture(t);
  const mdPath = f.makeUpload(f.winWork, 'one', 'batch1', 'note.md', 'secret-adjacent');
  const protectedError = error => error && error.code === 'protected_path' && error.statusCode === 403;
  // disk：附件绝对路径带 .mousecrew 段，照旧受保护
  assert.throws(() => f.files.read(...diskTarget(mdPath)), protectedError);
  // home：home 里也造一个附件形状
  const homePath = f.makeUpload(f.home, 'somewin', 'b', 'h.md', 'home attachment shape');
  assert.throws(() => f.files.read('home', path.join('.mousecrew', 'uploads', 'somewin', 'b', 'h.md')), protectedError);
  assert.throws(() => f.files.read(...diskTarget(homePath)), protectedError);
  // workspace：工位根里的附件形状照旧受保护
  f.makeUpload(f.workspace, 'one', 'b2', 'w.md', 'workspace attachment shape');
  assert.throws(() => f.files.read('workspace:one', path.join('.mousecrew', 'uploads', 'one', 'b2', 'w.md')), protectedError);
});

test('missing window, non-local window, unbuilt root and symlinked root are location_not_found', (t) => {
  const f = uploadFixture(t);
  const missing = hasCode('location_not_found');
  assert.throws(() => f.files.read('upload:nope', 'x.md'), missing);   // 花名册没有
  assert.throws(() => f.files.read('upload:remote', 'x.md'), missing); // 非本机窗口
  assert.throws(() => f.files.read('upload:other', 'x.md'), missing);  // 根还没建
  // 根被换成软链
  const real = path.join(f.root, 'elsewhere-root');
  fs.mkdirSync(real);
  fs.mkdirSync(path.join(f.otherWork, '.mousecrew', 'uploads'), { recursive: true });
  fs.symlinkSync(real, path.join(f.otherWork, '.mousecrew', 'uploads', 'other'));
  assert.throws(() => f.files.read('upload:other', 'x.md'), missing);
});

test('upload locations serve html checks, whole html bytes and images through the same boundary', (t) => {
  const f = uploadFixture(t);
  const htmlPath = f.makeUpload(f.winWork, 'one', 'batch1', 'page.html', '<html><body>预览我</body></html>');
  assert.deepEqual(f.files.checkHtml('upload:one', htmlPath), { size: Buffer.byteLength('<html><body>预览我</body></html>') });
  assert.equal(f.files.readWholeHtml('upload:one', 'batch1/page.html').bytes.toString(), '<html><body>预览我</body></html>');
  // 读图走通（1x1 PNG 魔数头）
  const png = Buffer.from('89504e470d0a1a0a0d0000000d49484452', 'hex');
  fs.mkdirSync(path.join(f.winWork, '.mousecrew', 'uploads', 'one', 'imgbatch'), { recursive: true });
  fs.writeFileSync(path.join(f.winWork, '.mousecrew', 'uploads', 'one', 'imgbatch', 'p.png'), png);
  const image = f.files.readImage('upload:one', 'imgbatch/p.png');
  assert.equal(image.mimeType, 'image/png');
  assert.ok(image.bytes.equals(png));
  // 非 html 不出预览
  assert.throws(() => f.files.checkHtml('upload:one', 'imgbatch/p.png'), hasCode('not_html'));
});

test('Mac server token case aliases are protected before opening through workspace home and disk', { skip: process.platform !== 'darwin' && 'native Mac filesystem case' }, async t => {
  const f = windowsFixture(t);
  if (!caseInsensitiveVolume(f.workspace)) {
    t.skip('case-sensitive volume: CaSeProbe exists but caseprobe does not'); return;
  }
  t.diagnostic('case-insensitive volume: CaSeProbe and caseprobe address the same file');
  fs.writeFileSync(f.tokenFile, 'fixture server token');
  for (const requested of ['SERVER.TOKEN', 'Server.Token']) {
    for (const args of f.targets(requested)) {
      await t.test(`${args[0]} ${requested}`, () => {
        const originalOpen = fs.openSync; let opened = false;
        fs.openSync = (...values) => { opened = true; return originalOpen(...values); };
        try {
          assert.throws(() => f.files.read(...args), error => error.code === 'protected_path' && error.statusCode === 403, args.join(' '));
          assert.equal(opened, false, 'credential aliases must be refused before opening the file');
        } finally { fs.openSync = originalOpen; }
      });
    }
  }
});

test('Mac server data directory case aliases stay protected through workspace home and disk', { skip: process.platform !== 'darwin' && 'native Mac filesystem case' }, async t => {
  const f = windowsFixture(t);
  if (!caseInsensitiveVolume(f.workspace)) {
    t.skip('case-sensitive volume: CaSeProbe exists but caseprobe does not'); return;
  }
  t.diagnostic('case-insensitive volume: CaSeProbe and caseprobe address the same file');
  fs.mkdirSync(f.dataDir);
  fs.writeFileSync(path.join(f.dataDir, 'database.bin'), 'fixture database bytes');
  for (const args of f.targets('SERVER-DATA/database.bin')) {
    await t.test(args[0], () => assert.throws(() => f.files.read(...args), error => error.code === 'protected_path' && error.statusCode === 403, args.join(' ')));
  }
});
