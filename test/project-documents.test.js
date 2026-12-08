const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ProjectDocuments = require('../src/lib/project-documents');
const { aliasOfExistingEntry, unsafeSegment } = require('../src/lib/windows-names');
const { normalizeAgent } = require('../src/config');
const { build } = require('../src/server');

const TOKEN = 'project-documents-test-token';

function temporaryRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-project-documents-'));
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await wait(10);
  }
  throw new Error('timed out waiting for project document change');
}

test('project documents create, read, and retain append-only confirmations', () => {
  const root = temporaryRoot();
  const projectsDir = path.join(root, 'projects');
  const times = [new Date('2026-09-27T01:00:00.000Z'), new Date('2026-09-27T02:00:00.000Z')];
  const projects = new ProjectDocuments({ projectsDir, now: () => times.shift(), debounceMs: 20 });
  try {
    const created = projects.ensureProjectFolder('Project-One');
    assert.deepEqual(created, { name: 'Project-One', created: true });
    assert.deepEqual(projects.ensureProjectFolder('Project-One'), { name: 'Project-One', created: false });

    const projectDir = path.join(projects.root, 'Project-One');
    fs.writeFileSync(path.join(projectDir, 'feature-map.md'), '# Map\nsecret phrase');
    assert.deepEqual(projects.listProjects().map(({ name, hasFeatureMap }) => ({ name, hasFeatureMap })), [
      { name: 'Project-One', hasFeatureMap: true },
    ]);

    let document = projects.readDocument('Project-One', 'feature-map.md');
    assert.equal(document.markdown, '# Map\nsecret phrase');
    assert.deepEqual(document.confirmation, {
      state: 'unconfirmed', confirmedAt: null, confirmedBy: null,
    });

    const firstHash = document.contentHash;
    document = projects.confirmDocument('Project-One', 'feature-map.md', firstHash);
    assert.deepEqual(document.confirmation, {
      state: 'current', confirmedAt: '2026-09-27T01:00:00.000Z', confirmedBy: 'human',
    });
    fs.writeFileSync(path.join(projectDir, 'feature-map.md'), '# Map\nchanged');
    assert.throws(
      () => projects.confirmDocument('Project-One', 'feature-map.md', firstHash),
      error => error.statusCode === 409 && error.code === 'document_changed',
    );
    document = projects.readDocument('Project-One', 'feature-map.md');
    assert.equal(document.confirmation.state, 'changed');
    assert.equal(document.confirmation.confirmedAt, '2026-09-27T01:00:00.000Z');

    projects.confirmDocument('Project-One', 'feature-map.md', document.contentHash);
    const records = JSON.parse(fs.readFileSync(path.join(projectDir, '.confirmations.json'), 'utf8'));
    assert.equal(records.length, 2);
    assert.deepEqual(records.map(record => record.actor), ['human', 'human']);
    assert.notEqual(records[0].contentHash, records[1].contentHash);
  } finally {
    projects.detach();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function silentProjects(root, events, rescanMs) {
  const projects = new ProjectDocuments({
    projectsDir: path.join(root, 'projects'), publishChange: event => events.push(event), debounceMs: 20, rescanMs,
  });
  projects.watcher.close();
  projects.watcher = null;
  return projects;
}

function seedProjects(root) {
  const projectsDir = path.join(root, 'projects');
  for (const [project, name, text] of [['kept', 'a.md', 'one'], ['going', 'b.md', 'two']]) {
    fs.mkdirSync(path.join(projectsDir, project), { recursive: true });
    fs.writeFileSync(path.join(projectsDir, project, name), text);
  }
  return projectsDir;
}

test('with the watcher silent, an edit, a new project and a removed project are each announced once by the rescan', async () => {
  const root = temporaryRoot();
  const projectsDir = seedProjects(root);
  const events = [];
  const projects = silentProjects(root, events, 40);
  try {
    fs.writeFileSync(path.join(projectsDir, 'kept', 'a.md'), 'one, edited');
    fs.mkdirSync(path.join(projectsDir, 'new-one'));
    fs.writeFileSync(path.join(projectsDir, 'new-one', 'c.md'), 'three');
    fs.rmSync(path.join(projectsDir, 'going'), { recursive: true });
    await waitFor(() => events.length >= 3);
    await wait(200);
    assert.deepEqual(events.map(event => event.project).sort(), ['going', 'kept', 'new-one']);
    assert.ok(events.every(event => event.type === 'project_documents_changed' && event.document === null));
    assert.deepEqual(projects.listProjects().map(project => project.name).sort(), ['kept', 'new-one']);
  } finally {
    projects.detach();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a change both the watcher and the rescan see is announced once', async () => {
  const root = temporaryRoot();
  const projectsDir = seedProjects(root);
  const events = [];
  const projects = new ProjectDocuments({
    projectsDir, publishChange: event => events.push(event), debounceMs: 20, rescanMs: 30,
  });
  try {
    fs.writeFileSync(path.join(projectsDir, 'kept', 'a.md'), 'one, edited');
    await waitFor(() => events.length >= 1);
    await wait(250);
    assert.deepEqual(events.map(event => event.project), ['kept']);
  } finally {
    projects.detach();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a rescan that trips over a file going away skips that round and the next round reports it', async () => {
  const root = temporaryRoot();
  const projectsDir = seedProjects(root);
  const events = [];
  const projects = silentProjects(root, events, 60_000);
  const statSync = fs.statSync;
  try {
    fs.writeFileSync(path.join(projectsDir, 'kept', 'a.md'), 'one, edited');
    fs.statSync = (...args) => {
      const error = new Error('ENOENT: no such file or directory');
      error.code = 'ENOENT';
      throw error;
    };
    assert.doesNotThrow(() => projects.rescanProjects());
    fs.statSync = statSync;
    await wait(60);
    assert.deepEqual(events, []);
    projects.rescanProjects();
    await waitFor(() => events.length >= 1);
    assert.deepEqual(events.map(event => event.project), ['kept']);
  } finally {
    fs.statSync = statSync;
    projects.detach();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a file going away under the read a rescan queued: that round announces nothing, the next rescan reports it', async () => {
  const root = temporaryRoot();
  const projectsDir = seedProjects(root);
  const events = [];
  const projects = silentProjects(root, events, 60_000);
  const statSync = fs.statSync;
  try {
    fs.writeFileSync(path.join(projectsDir, 'kept', 'a.md'), 'one, edited');
    projects.rescanProjects();
    fs.statSync = (...args) => {
      const error = new Error('ENOENT: no such file or directory');
      error.code = 'ENOENT';
      throw error;
    };
    await wait(100);
    fs.statSync = statSync;
    assert.deepEqual(events, []);
    projects.rescanProjects();
    await waitFor(() => events.length >= 1);
    assert.deepEqual(events.map(event => event.project), ['kept']);
  } finally {
    fs.statSync = statSync;
    projects.detach();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('after detach the rescan announces nothing', async () => {
  const root = temporaryRoot();
  const projectsDir = seedProjects(root);
  const events = [];
  const projects = silentProjects(root, events, 30);
  try {
    projects.detach();
    fs.writeFileSync(path.join(projectsDir, 'kept', 'a.md'), 'one, edited');
    await wait(200);
    assert.deepEqual(events, []);
  } finally {
    projects.detach();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('creating or rolling back a project folder is announced without the watcher, and the later watcher event does not repeat', async () => {
  const root = temporaryRoot();
  const events = [];
  const projects = new ProjectDocuments({
    projectsDir: path.join(root, 'projects'), publishChange: event => events.push(event), debounceMs: 20,
  });
  projects.watcher.close();
  projects.watcher = null;
  try {
    assert.deepEqual(projects.ensureProjectFolder('made-here'), { name: 'made-here', created: true });
    assert.deepEqual(events, [{ type: 'project_documents_changed', project: 'made-here', document: null }]);
    assert.deepEqual(projects.ensureProjectFolder('made-here'), { name: 'made-here', created: false });
    assert.equal(events.length, 1, 'an existing folder is not announced again');

    projects.onChange('made-here');
    await wait(60);
    assert.equal(events.length, 1, 'the watcher event for the same creation does not announce it twice');

    events.length = 0;
    projects.removeEmptyProjectFolder('made-here');
    assert.deepEqual(events, [{ type: 'project_documents_changed', project: 'made-here', document: null }]);
    assert.equal(fs.existsSync(path.join(root, 'projects', 'made-here')), false);
    assert.deepEqual(projects.listProjects().map(project => project.name), []);

    events.length = 0;
    projects.ensureProjectFolder('stays');
    fs.writeFileSync(path.join(root, 'projects', 'stays', 'note.md'), 'kept');
    events.length = 0;
    assert.throws(() => projects.removeEmptyProjectFolder('stays'), error => error.code === 'ENOTEMPTY');
    assert.deepEqual(events, [], 'a folder that stays behind is not announced as removed');
  } finally {
    projects.detach();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('project document boundaries reject traversal and symbolic links outside projectsDir', () => {
  const root = temporaryRoot();
  const outside = temporaryRoot();
  const projectsDir = path.join(root, 'projects');
  fs.mkdirSync(projectsDir);
  fs.mkdirSync(path.join(projectsDir, 'safe'));
  fs.writeFileSync(path.join(projectsDir, 'safe', 'plain.txt'), 'no');
  fs.writeFileSync(path.join(outside, 'outside.md'), 'outside');
  fs.writeFileSync(path.join(outside, 'confirmations.json'), '[]');
  fs.symlinkSync(outside, path.join(projectsDir, 'linked-project'));
  fs.symlinkSync(path.join(outside, 'outside.md'), path.join(projectsDir, 'safe', 'linked.md'));
  const projects = new ProjectDocuments({ projectsDir });
  try {
    assert.deepEqual(projects.listProjects().map(project => project.name), ['safe']);
    assert.throws(() => projects.readDocument('safe', 'absent.md'), error => error.statusCode === 404);
    assert.throws(() => projects.readDocument('../outside', 'outside.md'), error => error.statusCode === 400);
    assert.throws(() => projects.readDocument('linked-project', 'outside.md'), error => error.statusCode === 404);
    assert.throws(() => projects.readDocument('safe', 'linked.md'), error => error.statusCode === 404);
    assert.throws(() => projects.readDocument('safe', 'plain.txt'), error => error.code === 'markdown_required');
    fs.writeFileSync(path.join(projectsDir, 'safe', 'local.md'), 'local');
    fs.symlinkSync(
      path.join(outside, 'confirmations.json'), path.join(projectsDir, 'safe', '.confirmations.json'),
    );
    assert.throws(
      () => projects.readDocument('safe', 'local.md'),
      /.confirmations.json must be a plain file/,
    );
  } finally {
    projects.detach();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }

  const redirected = temporaryRoot();
  const target = temporaryRoot();
  const link = path.join(redirected, 'projects');
  fs.symlinkSync(target, link);
  try {
    assert.throws(
      () => new ProjectDocuments({ projectsDir: link }),
      /projectsDir must be a plain directory/,
    );
  } finally {
    fs.rmSync(redirected, { recursive: true, force: true });
    fs.rmSync(target, { recursive: true, force: true });
  }
});

test('watching debounces Markdown changes and ignores editor temporary files', async () => {
  const root = temporaryRoot();
  const projectDir = path.join(root, 'projects', 'watch-me');
  fs.mkdirSync(projectDir, { recursive: true });
  const events = [];
  const projects = new ProjectDocuments({
    projectsDir: path.join(root, 'projects'), publishChange: event => events.push(event), debounceMs: 30,
  });
  projects.watcher.close();
  projects.watcher = null;
  try {
    fs.writeFileSync(path.join(root, 'projects', '.edit.tmp'), 'temporary root file');
    projects.onChange('.edit.tmp');
    fs.writeFileSync(path.join(root, 'projects', 'root-note.md'), 'not a project');
    projects.onChange('root-note.md');
    fs.writeFileSync(path.join(projectDir, '.feature-map.md.tmp'), 'temporary');
    projects.onChange('watch-me/.feature-map.md.tmp');
    await wait(80);
    assert.deepEqual(events, []);

    fs.writeFileSync(path.join(projectDir, 'feature-map.md'), 'one');
    projects.onChange('watch-me/feature-map.md');
    fs.writeFileSync(path.join(projectDir, 'feature-map.md'), 'two');
    projects.onChange('watch-me/feature-map.md');
    await waitFor(() => events.length === 1);
    await wait(60);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'project_documents_changed');
    assert.equal(events[0].project, 'watch-me');
    assert.ok(events[0].document === 'feature-map.md' || events[0].document === null);
  } finally {
    projects.detach();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('watch bursts keep one known Markdown name and widen unknown or multiple names to null', async () => {
  const root = temporaryRoot();
  const projectsDir = path.join(root, 'projects');
  const projectDir = path.join(projectsDir, 'watch-me');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'feature-map.md'), 'before');
  const events = [];
  const projects = new ProjectDocuments({
    projectsDir, publishChange: event => events.push(event), debounceMs: 20,
  });
  projects.watcher.close();
  projects.watcher = null;
  try {
    fs.writeFileSync(path.join(projectDir, 'feature-map.md'), 'named');
    projects.onChange('watch-me');
    projects.onChange('watch-me/feature-map.md');
    await waitFor(() => events.length === 1);
    assert.equal(events[0].document, 'feature-map.md');

    events.length = 0;
    fs.writeFileSync(path.join(projectDir, 'feature-map.md'), 'unknown');
    projects.onChange('watch-me');
    await waitFor(() => events.length === 1);
    assert.equal(events[0].document, null);

    events.length = 0;
    fs.writeFileSync(path.join(projectDir, 'alpha.md'), 'alpha');
    fs.writeFileSync(path.join(projectDir, 'beta.md'), 'beta');
    projects.onChange('watch-me/alpha.md');
    projects.onChange('watch-me/beta.md');
    await waitFor(() => events.length === 1);
    assert.equal(events[0].document, null);
  } finally {
    projects.detach();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('watch events preserve a project named like the root and report its creation and deletion', async () => {
  const root = temporaryRoot();
  const projectsDir = path.join(root, 'projects');
  fs.mkdirSync(projectsDir);
  const events = [];
  const projects = new ProjectDocuments({
    projectsDir, publishChange: event => events.push(event), debounceMs: 30,
  });
  projects.watcher.close();
  projects.watcher = null;
  const sameNameProject = path.join(projectsDir, 'projects');
  try {
    fs.mkdirSync(sameNameProject);
    projects.onChange('projects');
    await waitFor(() => events.length === 1);
    await wait(60);
    assert.deepEqual(events, [{
      type: 'project_documents_changed', project: 'projects', document: null,
    }]);

    events.length = 0;
    fs.writeFileSync(path.join(sameNameProject, 'feature-map.md'), 'same name changed');
    projects.onChange('projects/feature-map.md');
    await waitFor(() => events.length === 1);
    await wait(60);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'project_documents_changed');
    assert.equal(events[0].project, 'projects');
    assert.ok(events[0].document === 'feature-map.md' || events[0].document === null);
    assert.equal(projects.readDocument('projects', 'feature-map.md').markdown, 'same name changed');

    events.length = 0;
    fs.rmSync(sameNameProject, { recursive: true });
    projects.onChange('projects');
    await waitFor(() => events.length === 1);
    await wait(60);
    assert.deepEqual(events, [{
      type: 'project_documents_changed', project: 'projects', document: null,
    }]);
  } finally {
    projects.detach();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('authenticated project-tree routes publish file changes through group SSE', async (t) => {
  const root = temporaryRoot();
  const projectsDir = path.join(root, 'projects');
  const tokenFile = path.join(root, 'auth.json');
  const agentsFile = path.join(root, 'agents.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }));
  fs.chmodSync(tokenFile, 0o600);
  const roster = [{ id: 'worker', transport: 'terminal', terminal: { adapter: 'fake' } }];
  fs.writeFileSync(agentsFile, JSON.stringify({ agents: roster }));
  const agents = roster.map(normalizeAgent);
  const config = {
    host: '127.0.0.1', port: 0,
    dbPath: path.join(root, 'test.db'), archivePath: path.join(root, 'archive.jsonl'),
    projectsDir, projectDiscoveryFile: path.join(root, 'project-discovery.json'),
    tokenFile, projects: [], workspaces: [],
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
  };
  const ctx = build({ config, agents, roster, agentsFile });
  ctx.projectDocuments.watcher.close();
  ctx.projectDocuments.watcher = null;
  const server = http.createServer(ctx.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const close = async () => {
    ctx.projectDocuments.detach();
    ctx.meetings.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.manager.destroyAll();
    await ctx.store.close();
    if (server.closeAllConnections) server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  };
  t.after(close);

  const call = async (method, route, body, authorized = true) => {
    const response = await fetch(base + route, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(authorized ? { Authorization: `Bearer ${TOKEN}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  assert.equal((await call('GET', '/api/project-tree/projects', undefined, false)).status, 401);
  const created = await call('POST', '/api/project-tree/projects', { name: 'demo' });
  assert.equal(created.status, 201);
  assert.equal(created.body.project.name, 'demo');
  const removed = await fetch(`${base}/api/project-tree/projects/demo/documents`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(removed.status, 404);
  await wait(180);

  const stream = await fetch(`${base}/api/group/events`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  const reader = stream.body.getReader();
  t.after(() => reader.cancel());
  await reader.read();
  fs.writeFileSync(path.join(projectsDir, 'demo', 'feature-map.md'), '# Feature map\nAPP-DARK-CODE');
  ctx.projectDocuments.onChange('demo/feature-map.md');

  const decoder = new TextDecoder();
  let buffer = '';
  let event;
  const deadline = Date.now() + 2000;
  while (!event && Date.now() < deadline) {
    const read = await Promise.race([
      reader.read(),
      wait(2000).then(() => ({ done: true, value: null })),
    ]);
    if (read.done) break;
    buffer += decoder.decode(read.value, { stream: true });
    for (const line of buffer.split('\n')) {
      if (!line.startsWith('data: ')) continue;
      const parsed = JSON.parse(line.slice(6));
      if (parsed.type === 'project_documents_changed' && parsed.project === 'demo') event = parsed;
    }
  }
  assert.equal(event.type, 'project_documents_changed');
  assert.equal(event.project, 'demo');
  assert.ok(event.document === 'feature-map.md' || event.document === null);

  const read = await call('GET', '/api/project-tree/projects/demo/documents/feature-map.md');
  assert.equal(read.status, 200);
  assert.equal(read.body.document.markdown.includes('APP-DARK-CODE'), true);
  assert.equal(read.body.document.confirmation.state, 'unconfirmed');
  fs.writeFileSync(path.join(projectsDir, 'demo', 'feature-map.md'), '# changed before confirm');
  const stale = await call('POST', '/api/project-tree/projects/demo/documents/feature-map.md/confirm', {
    contentHash: read.body.document.contentHash,
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'document_changed');

  const refreshed = await call('GET', '/api/project-tree/projects/demo/documents/feature-map.md');
  const confirmed = await call('POST', '/api/project-tree/projects/demo/documents/feature-map.md/confirm', {
    contentHash: refreshed.body.document.contentHash,
  });
  assert.equal(confirmed.body.document.confirmation.state, 'current');
  fs.writeFileSync(path.join(projectsDir, 'demo', 'feature-map.md'), '# changed after confirm');
  const changed = await call('GET', '/api/project-tree/projects/demo/documents/feature-map.md');
  assert.equal(changed.body.document.confirmation.state, 'changed');
});

test('the Windows name rule judges names by text alone, on every platform', () => {
  // 只看名字、不碰盘：Windows 上这三种先在门口挡掉（尾点尾空格、冒号、设备名）
  const rejected = ['safe.', 'safe ', '.. ', '. ', '...', '.. .', 'ab:c', 'a.md:x.md',
    'safe::$INDEX_ALLOCATION', '..::$INDEX_ALLOCATION', 'CON', 'con', 'con.md', 'Nul', 'nul.txt',
    'COM1', 'COM1.md', 'COM0', 'LPT0', 'COM\u00b9', 'COM\u00b2', 'COM\u00b3', 'LPT\u00b9', 'LPT\u00b2',
    'LPT\u00b3', 'CONIN$', 'CONOUT$', 'CONIN$.md'];
  for (const name of rejected) assert.equal(unsafeSegment(name, { windows: true }), true, name);
  const accepted = ['safe', 'a.md', 'SAFE~1', 'FEATUR~1.MD', 'console', 'COM10', 'LPT10', 'conference',
    '.confirmations.json', 'COM'];
  for (const name of accepted) assert.equal(unsafeSegment(name, { windows: true }), false, name);
  // 同一条判法在别的平台上不生效：Mac 上叫 safe. / ab:c 的名字照今天照常
  for (const name of ['safe.', 'ab:c', 'CON']) {
    assert.equal(unsafeSegment(name, { windows: false }), false, name);
    assert.equal(unsafeSegment(name, { windows: process.platform === 'win32' }) , process.platform === 'win32', name);
  }
});

test('an entry whose file number or lstat answer cannot be read is not treated as "not an alias"', t => {
  // 只调认别名那个函数（不碰 Windows 才有的东西），所以 Mac 上就能跑
  const root = temporaryRoot();
  fs.mkdirSync(path.join(root, 'plain'), { recursive: true });
  fs.mkdirSync(path.join(root, 'other'), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const real = fs.lstatSync;
  const replace = impl => {
    const mock = t.mock.method(fs, 'lstatSync', impl);
    return () => mock.mock.restore();
  };
  const onlyOther = impl => (target, ...rest) =>
    (path.basename(String(target)) === 'other' ? impl(target) : real(target, ...rest));

  // 对照：两个真目录都在，谁也不是别人的别名
  assert.deepEqual(aliasOfExistingEntry(root, 'plain'), { alias: null, unknown: null });

  // 条目 lstat 回 EACCES：认不出它是不是别的名字 —— 不许当成「不是别名」往下建
  let restore = replace(onlyOther(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); }));
  let probe = aliasOfExistingEntry(root, 'plain');
  restore();
  assert.equal(probe.alias, null);
  assert.match(probe.unknown, /"other".*EACCES/);

  // 条目文件号拿不到（0）
  restore = replace(onlyOther(() => ({ isDirectory: () => true, isSymbolicLink: () => false, ino: 0n, dev: 1n })));
  probe = aliasOfExistingEntry(root, 'plain');
  restore();
  assert.equal(probe.alias, null);
  assert.match(probe.unknown, /"other" has no file number/);

  // 要认的那个名字自己没有文件号
  const noNumberFor = name => (target, ...rest) =>
    (path.basename(String(target)) === name
      ? { isDirectory: () => true, isSymbolicLink: () => false, ino: 0n, dev: 1n }
      : real(target, ...rest));
  restore = replace(noNumberFor('plain'));
  probe = aliasOfExistingEntry(root, 'plain');
  restore();
  assert.equal(probe.alias, null);
  assert.match(probe.unknown, /"plain" has no file number/);

  // 条目列完目录又没了（ENOENT）：照旧跳过，不算认不出
  restore = replace(onlyOther(() => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }); }));
  probe = aliasOfExistingEntry(root, 'plain');
  restore();
  assert.deepEqual(probe, { alias: null, unknown: null });
});

test('a project folder whose name ends with a dot is ordinary where the filesystem allows it', () => {
  if (process.platform === 'win32') return; // Windows 上这种名字在门口就拒了，见 project-documents-windows.test.js
  const root = temporaryRoot();
  const projectsDir = path.join(root, 'projects');
  fs.mkdirSync(path.join(projectsDir, 'safe.'), { recursive: true });
  fs.writeFileSync(path.join(projectsDir, 'safe.', 'a.md'), '# A\n');
  const projects = new ProjectDocuments({ projectsDir });
  try {
    assert.deepEqual(projects.listProjects().map(project => project.name), ['safe.']);
    assert.equal(projects.readDocument('safe.', 'a.md').markdown, '# A\n');
    assert.equal(projects.ensureProjectFolder('safe.').created, false);
  } finally {
    projects.detach();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a symbolic link to a sibling project never answers as a project', () => {
  const root = temporaryRoot();
  const projectsDir = path.join(root, 'projects');
  fs.mkdirSync(path.join(projectsDir, 'safe'), { recursive: true });
  fs.writeFileSync(path.join(projectsDir, 'safe', 'a.md'), '# A\n');
  fs.symlinkSync(path.join(projectsDir, 'safe'), path.join(projectsDir, 'sibling'));
  const projects = new ProjectDocuments({ projectsDir });
  try {
    assert.deepEqual(projects.listProjects().map(project => project.name), ['safe']);
    assert.throws(() => projects.projectDirectory('sibling'), error => error.statusCode === 404);
    assert.throws(() => projects.readDocument('sibling', 'a.md'), error => error.statusCode === 404);
    assert.throws(() => projects.confirmDocument('sibling', 'a.md', '0'.repeat(64)), error => error.statusCode === 404);
  } finally {
    projects.detach();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('confirmation records spelled in another case are a link the product refuses', t => {
  const root = temporaryRoot();
  const probe = path.join(root, 'probe.txt');
  fs.writeFileSync(probe, 'x');
  if (!fs.existsSync(path.join(root, 'PROBE.TXT'))) {
    // 判法：写上 probe.txt 以后问 PROBE.TXT 在不在；不在就是这个卷分大小写
    t.skip(`this volume is case-sensitive (PROBE.TXT is not the same file as probe.txt), so .CONFIRMATIONS.JSON cannot be the same name here`);
    fs.rmSync(root, { recursive: true, force: true });
    return;
  }
  const projectsDir = path.join(root, 'projects');
  const project = path.join(projectsDir, 'safe');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'a.md'), '# A\n');
  fs.writeFileSync(path.join(project, 'other.md'), '# Other\n');
  fs.symlinkSync(path.join(project, 'other.md'), path.join(project, '.CONFIRMATIONS.JSON'));
  const projects = new ProjectDocuments({ projectsDir });
  try {
    assert.throws(() => projects.readDocument('safe', 'a.md'), /.confirmations.json must be a plain file/);
    const hash = require('node:crypto').createHash('sha256').update('# A\n').digest('hex');
    assert.throws(() => projects.confirmDocument('safe', 'a.md', hash), /.confirmations.json must be a plain file/);
    assert.equal(fs.readFileSync(path.join(project, 'other.md'), 'utf8'), '# Other\n');
  } finally {
    projects.detach();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
