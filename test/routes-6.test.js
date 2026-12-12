const { assert, boot, createSideQueue, createWorkspaceArchive, createWorkspacesRouter, crypto, express, fs, http, normalizeAgent, open, os, path, png, test, validateAgents, workspaceAvatarPath } = require('./routes-helpers.cjs');


test('workspace writes isolate validation errors and restore reports roster conflicts separately', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-validation-isolation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const makeDir = (name) => {
    const directory = path.join(root, name);
    fs.mkdirSync(directory, { recursive: true });
    return directory;
  };

  const patchWorkspaces = [
    { id: 'one', displayName: 'One', workDir: makeDir('patch-one') },
    { id: 'other', displayName: 'Other', workDir: makeDir('patch-other') },
  ];
  const patchRaw = [
    { id: 'one-main', displayName: 'One', workspace: 'one' },
    { id: 'other-private-window', displayName: 'Shared', workspace: 'other' },
  ].map(row => ({ ...row, transport: 'local', runner: 'exec', exec: { command: '/bin/true' } }));
  const patch = await boot(t, patchRaw.map(agent => normalizeAgent(agent, patchWorkspaces)), {},
    { workspaces: patchWorkspaces, agents: patchRaw });
  const patchBefore = fs.readFileSync(patch.agentsFile, 'utf8');
  const patchResult = await patch.call('PATCH', '/api/workspaces/one', { mouseName: 'Shared' });
  assert.equal(patchResult.status, 400);
  assert.deepEqual(patchResult.body.details, ['和另一个工作区冲突。']);
  assert.equal(JSON.stringify(patchResult.body).includes('other-private-window'), false);
  assert.equal(fs.readFileSync(patch.agentsFile, 'utf8'), patchBefore);

  const createWorkspaces = [{ id: 'other', displayName: 'Other', workDir: makeDir('create-other') }];
  const createRaw = [{ id: 'other-main', displayName: 'Shared', workspace: 'other',
    transport: 'local', runner: 'exec', exec: { command: '/bin/true' } }];
  const create = await boot(t, createRaw.map(agent => normalizeAgent(agent, createWorkspaces)), {},
    { workspaces: createWorkspaces, agents: createRaw });
  const createBefore = fs.readFileSync(create.agentsFile, 'utf8');
  const createResult = await create.call('POST', '/api/workspaces', {
    displayName: 'Shared', workDir: makeDir('create-target'),
  });
  assert.equal(createResult.status, 400);
  assert.deepEqual(createResult.body.details, ['和另一个工作区冲突。']);
  assert.equal(JSON.stringify(createResult.body).includes('other-main'), false);
  assert.equal(fs.readFileSync(create.agentsFile, 'utf8'), createBefore);

  const archiveWorkspaces = [
    { id: 'target', displayName: 'Target', workDir: makeDir('archive-target') },
    { id: 'left', displayName: 'Left', workDir: makeDir('archive-left') },
    { id: 'right', displayName: 'Right', workDir: makeDir('archive-right') },
  ];
  const archiveRaw = [
    { id: 'target-main', displayName: 'Target', workspace: 'target' },
    { id: 'left-main', displayName: 'Shared', workspace: 'left' },
    { id: 'right-main', displayName: 'Shared', workspace: 'right' },
  ].map(row => ({ ...row, transport: 'local', runner: 'exec', exec: { command: '/bin/true' } }));
  const archive = await boot(t, archiveRaw.map(agent => normalizeAgent(agent, archiveWorkspaces)), {},
    { workspaces: archiveWorkspaces, agents: archiveRaw });
  const archiveResult = await archive.call('POST', '/api/workspaces/target/archive');
  assert.equal(archiveResult.status, 200, JSON.stringify(archiveResult.body));

  const restoreWorkspaces = [
    { id: 'other', displayName: 'Other', workDir: makeDir('restore-other') },
    { id: 'spare', displayName: 'Spare', workDir: makeDir('restore-spare') },
  ];
  const restoreRaw = [{ id: 'other-private-window', displayName: 'Shared', workspace: 'other',
    transport: 'local', runner: 'exec', exec: { command: '/bin/true' } }];
  const restore = await boot(t, restoreRaw.map(agent => normalizeAgent(agent, restoreWorkspaces)), {},
    { workspaces: restoreWorkspaces, agents: restoreRaw });
  const archivedDir = makeDir('restore-target');
  const record = createWorkspaceArchive({ dataDir: restore.dir }).create({
    workspace: { id: 'archived', displayName: 'Archived', workDir: archivedDir },
    workspaceIndex: 1,
    windows: [{ id: 'archived-main', displayName: 'Shared', workspace: 'archived',
      transport: 'local', runner: 'exec', exec: { command: '/bin/true' } }],
    windowIndexes: [1], avatarPath: workspaceAvatarPath(archivedDir),
  });
  const restoreRosterBefore = fs.readFileSync(restore.agentsFile, 'utf8');
  const restoreRecordBefore = fs.readFileSync(path.join(restore.dir, 'workspace-archives', `${record.id}.json`), 'utf8');
  const restoreResult = await restore.call('POST', `/api/workspace-archives/${record.id}/restore`);
  assert.equal(restoreResult.status, 409);
  assert.equal(restoreResult.body.code, 'roster_conflict');
  assert.deepEqual(restoreResult.body.details, ['和另一个工作区冲突。']);
  assert.equal(JSON.stringify(restoreResult.body).includes('other-private-window'), false);
  assert.equal(fs.readFileSync(restore.agentsFile, 'utf8'), restoreRosterBefore);
  assert.equal(fs.readFileSync(path.join(restore.dir, 'workspace-archives', `${record.id}.json`), 'utf8'),
    restoreRecordBefore);
});

test('workspace archive writes one reversible record without changing the workspace directory', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-archive-happy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workDir = path.join(root, 'workspace');
  fs.mkdirSync(path.join(workDir, '.mousecrew', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(workDir, 'keep.txt'), 'keep\n');
  fs.writeFileSync(path.join(workDir, '.mousecrew', 'sessions', 'session.txt'), 'session\n');
  const workspaces = [{
    id: 'ws', displayName: 'Workspace', mouseName: '鼠', workDir,
    env: { SECRET_VALUE: 'do-not-leak' }, homeIdentity: { id: 'mouse', name: '鼠', aliases: ['小鼠'] },
  }, { id: 'spare', displayName: 'Spare', workDir: path.join(root, 'spare') }];
  fs.mkdirSync(workspaces[1].workDir);
  const raw = [
    { id: 'main', displayName: '鼠', workspace: 'ws', homeIdentity: { id: 'main-home', aliases: [] } },
    { id: 'side', displayName: '鼠 · 线', workspace: 'ws', homeIdentity: { id: 'side-home', aliases: [] },
      side: { parent: 'main', branch: '支', parentThread: '线', collected: false } },
  ].map(row => ({ ...row, transport: 'local', runner: 'exec', exec: { command: '/bin/true' } }));
  const { call, ctx, dir, agentsFile } = await boot(t,
    raw.map(agent => normalizeAgent(agent, workspaces)), {}, { workspaces, agents: raw });
  const avatar = png(32, 32);
  fs.mkdirSync(path.dirname(workspaceAvatarPath(workDir)), { recursive: true });
  fs.writeFileSync(workspaceAvatarPath(workDir), avatar);
  const snapshot = () => {
    const out = {};
    const visit = (directory) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) visit(file);
        else out[path.relative(workDir, file)] = fs.readFileSync(file).toString('base64');
      }
    };
    visit(workDir);
    return out;
  };
  const beforeFiles = snapshot();
  const beforeRoster = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
  const archived = await call('POST', '/api/workspaces/ws/archive');
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.match(archived.body.archive.id, /^[0-9a-f-]{36}$/);
  assert.equal(JSON.stringify(archived.body).includes('do-not-leak'), false);
  assert.deepEqual(snapshot(), beforeFiles);
  assert.deepEqual(JSON.parse(fs.readFileSync(agentsFile, 'utf8')), {
    workspaces: [workspaces[1]], agents: [],
  });
  assert.equal(ctx.manager.get('main'), null);
  assert.equal(ctx.manager.get('side'), null);
  const archiveFile = path.join(dir, 'workspace-archives', `${archived.body.archive.id}.json`);
  const record = JSON.parse(fs.readFileSync(archiveFile, 'utf8'));
  assert.equal(record.workspace.env.SECRET_VALUE, 'do-not-leak');
  assert.equal(record.windows.find(item => item.id === 'side').homeIdentity.id, 'side-home');
  assert.deepEqual(Buffer.from(record.avatarPngBase64, 'base64'), avatar);
  const listed = await call('GET', '/api/workspace-archives');
  assert.deepEqual(Object.keys(listed.body.archives[0]).sort(), [
    'active', 'archivedAt', 'avatarSkipped', 'id', 'mouseName', 'restoredAt',
    'windowCount', 'workDir', 'workDirExists', 'workspaceId', 'workspaceName',
  ]);
  assert.equal(listed.body.archives[0].workspaceId, 'ws');
  assert.equal(listed.body.archives[0].workspaceName, 'Workspace');
  assert.equal(listed.body.archives[0].mouseName, '鼠');
  assert.equal(listed.body.archives[0].workDir, workDir);
  assert.equal(listed.body.archives[0].active, false);
  assert.equal(listed.body.archives[0].workDirExists, true);
  assert.equal(listed.body.archives[0].windowCount, 2);
  assert.equal(listed.body.archives[0].avatarSkipped, false);
  fs.writeFileSync(workspaceAvatarPath(workDir), png(16, 16));
  const restored = await call('POST', `/api/workspace-archives/${record.id}/restore`);
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  const restoredRoster = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
  assert.deepEqual(restoredRoster.workspaces, beforeRoster.workspaces);
  assert.deepEqual(restoredRoster.agents.find(item => item.id === 'main'),
    beforeRoster.agents.find(item => item.id === 'main'));
  assert.deepEqual(restoredRoster.agents.find(item => item.id === 'side'), {
    ...beforeRoster.agents.find(item => item.id === 'side'),
    side: { ...beforeRoster.agents.find(item => item.id === 'side').side, collected: true },
  });
  assert.ok(ctx.manager.get('main'));
  assert.equal(ctx.manager.get('side').side.collected, true);
  const sideWindows = await call('GET', '/api/side-windows');
  assert.equal(sideWindows.body.workspaces.find(item => item.workspace === 'ws').awake, 0);
  assert.deepEqual(snapshot(), beforeFiles);
  assert.ok(JSON.parse(fs.readFileSync(archiveFile, 'utf8')).restoredAt);
  const restoredRosterBeforeRetry = fs.readFileSync(agentsFile, 'utf8');
  const archiveDir = path.join(dir, 'workspace-archives');
  const archivesBeforeRetry = fs.readdirSync(archiveDir).sort().map(name => [
    name, fs.readFileSync(path.join(archiveDir, name)).toString('base64'),
  ]);
  const restoredAgain = await call('POST', `/api/workspace-archives/${record.id}/restore`);
  assert.equal(restoredAgain.status, 409);
  assert.equal(restoredAgain.body.code, 'already_restored');
  assert.equal(fs.readFileSync(agentsFile, 'utf8'), restoredRosterBeforeRetry);
  assert.deepEqual(fs.readdirSync(archiveDir).sort().map(name => [
    name, fs.readFileSync(path.join(archiveDir, name)).toString('base64'),
  ]), archivesBeforeRetry);
  assert.equal((await call('GET', '/api/main-agent')).body.problem, 'missing');
  const logs = fs.readFileSync(path.join(dir, 'server-log.jsonl'), 'utf8');
  assert.equal(logs.includes('do-not-leak'), false);
});

test('workspace archive skips an invalid avatar and remains listable and restorable', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-archive-invalid-avatar-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workDir = path.join(root, 'workspace');
  const workspaces = [
    { id: 'ws', displayName: 'Workspace', workDir },
    { id: 'spare', displayName: 'Spare', workDir: path.join(root, 'spare') },
  ];
  for (const workspace of workspaces) fs.mkdirSync(workspace.workDir, { recursive: true });
  const raw = [{ id: 'main', displayName: 'Main', workspace: 'ws', transport: 'local', runner: 'exec', exec: { command: '/bin/true' } }];
  const { call, dir } = await boot(t,
    raw.map(agent => normalizeAgent(agent, workspaces)), {}, { workspaces, agents: raw });
  const invalidAvatar = Buffer.from('not a png');
  const avatarPath = workspaceAvatarPath(workDir);
  fs.mkdirSync(path.dirname(avatarPath), { recursive: true });
  fs.writeFileSync(avatarPath, invalidAvatar);

  const archived = await call('POST', '/api/workspaces/ws/archive');
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.equal(archived.body.archive.avatarSkipped, true);
  const recordFile = path.join(dir, 'workspace-archives', `${archived.body.archive.id}.json`);
  const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
  assert.equal(record.avatarPngBase64, null);
  assert.equal(record.avatarSkipped, true);
  const listed = await call('GET', '/api/workspace-archives');
  assert.equal(listed.body.archives[0].unreadable, undefined);
  assert.equal(listed.body.archives[0].avatarSkipped, true);
  const restored = await call('POST', `/api/workspace-archives/${record.id}/restore`);
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.deepEqual(fs.readFileSync(avatarPath), invalidAvatar);
});

test('workspace restore without an archived avatar leaves the current avatar untouched', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-archive-no-avatar-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workDir = path.join(root, 'workspace');
  const workspaces = [
    { id: 'ws', displayName: 'Workspace', workDir },
    { id: 'spare', displayName: 'Spare', workDir: path.join(root, 'spare') },
  ];
  for (const workspace of workspaces) fs.mkdirSync(workspace.workDir, { recursive: true });
  const raw = [{
    id: 'main', displayName: 'Main', workspace: 'ws', transport: 'local',
    runner: 'exec', exec: { command: '/bin/true' },
  }];
  const { call, dir } = await boot(t,
    raw.map(agent => normalizeAgent(agent, workspaces)), {}, { workspaces, agents: raw });

  const archived = await call('POST', '/api/workspaces/ws/archive');
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  const recordFile = path.join(dir, 'workspace-archives', `${archived.body.archive.id}.json`);
  const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
  assert.equal(record.avatarPngBase64, null);
  assert.equal(record.avatarSkipped, false);
  const avatarPath = workspaceAvatarPath(workDir);
  const currentAvatar = png(24, 24);
  fs.mkdirSync(path.dirname(avatarPath), { recursive: true });
  fs.writeFileSync(avatarPath, currentAvatar);

  const restored = await call('POST', `/api/workspace-archives/${record.id}/restore`);
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.deepEqual(fs.readFileSync(avatarPath), currentAvatar);
});

test('workspace archive refuses the last workspace before preparing or removing windows', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-archive-last-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const workspaces = [{ id: 'ws', displayName: 'Workspace', workDir }];
  const raw = [{ id: 'main', displayName: 'Main', workspace: 'ws', transport: 'local', runner: 'exec', exec: { command: '/bin/true' } }];
  const { call, ctx, agentsFile, dir } = await boot(t,
    raw.map(agent => normalizeAgent(agent, workspaces)), {}, { workspaces, agents: raw });
  const before = fs.readFileSync(agentsFile, 'utf8');
  const prepareRemove = t.mock.method(ctx.manager, 'prepareRemove');
  const result = await call('POST', '/api/workspaces/ws/archive');
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'last_workspace');
  assert.equal(prepareRemove.mock.callCount(), 0);
  assert.equal(fs.readFileSync(agentsFile, 'utf8'), before);
  assert.equal(ctx.manager.get('main').id, 'main');
  assert.deepEqual(fs.existsSync(path.join(dir, 'workspace-archives'))
    ? fs.readdirSync(path.join(dir, 'workspace-archives')) : [], []);
});

test('workspace archive refuses busy, queued, main-agent, and unwritable requests before roster removal', async (t) => {
  const fixture = async (name) => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `workspace-archive-${name}-`));
    t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
    const workspaces = [
      { id: 'ws', displayName: 'Workspace', workDir, sideLimit: 0 },
      { id: 'spare', displayName: 'Spare', workDir: path.join(workDir, 'spare') },
    ];
    fs.mkdirSync(workspaces[1].workDir);
    const raw = [{ id: 'main', displayName: 'Main', workspace: 'ws', transport: 'local', runner: 'exec', exec: { command: '/bin/true' } }];
    return boot(t, raw.map(agent => normalizeAgent(agent, workspaces)), {}, { workspaces, agents: raw });
  };

  const archiveFiles = (value) => {
    const directory = path.join(value.dir, 'workspace-archives');
    return fs.existsSync(directory) ? fs.readdirSync(directory) : [];
  };

  const busy = await fixture('busy');
  busy.ctx.manager.runtime('main').state = 'busy';
  const busyRoster = fs.readFileSync(busy.agentsFile, 'utf8');
  const busyResult = await busy.call('POST', '/api/workspaces/ws/archive');
  assert.equal(busyResult.status, 409);
  assert.deepEqual(busyResult.body.windows, ['main']);
  assert.equal(busyResult.body.code, 'workspace_busy');
  assert.equal(fs.readFileSync(busy.agentsFile, 'utf8'), busyRoster);
  assert.equal(busy.ctx.manager.get('main').id, 'main');
  assert.deepEqual(archiveFiles(busy), []);

  const queued = await fixture('queued');
  const project = await queued.call('POST', '/api/projects', { name: '排队项目' });
  const queuedOpen = await queued.call('POST', '/api/workspaces/ws/side-windows', {
    topic: '排队线', project: project.body.id, runner: 'claude',
  });
  assert.equal(queuedOpen.status, 202, JSON.stringify(queuedOpen.body));
  const queuedRoster = fs.readFileSync(queued.agentsFile, 'utf8');
  const queuedResult = await queued.call('POST', '/api/workspaces/ws/archive');
  assert.equal(queuedResult.status, 409);
  assert.equal(queuedResult.body.code, 'workspace_queued');
  assert.equal(fs.readFileSync(queued.agentsFile, 'utf8'), queuedRoster);
  assert.equal(queued.ctx.manager.get('main').id, 'main');
  assert.deepEqual(archiveFiles(queued), []);

  const mainAgent = await fixture('main-agent');
  assert.equal((await mainAgent.call('PUT', '/api/main-agent', { workspace: 'ws' })).status, 200);
  const mainAgentRoster = fs.readFileSync(mainAgent.agentsFile, 'utf8');
  const mainAgentResult = await mainAgent.call('POST', '/api/workspaces/ws/archive');
  assert.equal(mainAgentResult.status, 409);
  assert.equal(mainAgentResult.body.code, 'main_agent_workspace');
  assert.equal(fs.readFileSync(mainAgent.agentsFile, 'utf8'), mainAgentRoster);
  assert.equal(mainAgent.ctx.manager.get('main').id, 'main');
  assert.deepEqual(archiveFiles(mainAgent), []);

  const nonLocalRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-archive-non-local-'));
  t.after(() => fs.rmSync(nonLocalRoot, { recursive: true, force: true }));
  const nonLocalWorkspaces = [
    { id: 'ws', displayName: 'Workspace', workDir: nonLocalRoot },
    { id: 'spare', displayName: 'Spare', workDir: path.join(nonLocalRoot, 'spare') },
  ];
  fs.mkdirSync(nonLocalWorkspaces[1].workDir);
  const nonLocalRaw = [{ id: 'terminal', displayName: 'Terminal', workspace: 'ws',
    transport: 'terminal', terminal: { adapter: 'none' } }];
  const nonLocal = await boot(t,
    nonLocalRaw.map(agent => normalizeAgent(agent, nonLocalWorkspaces)), {},
    { workspaces: nonLocalWorkspaces, agents: nonLocalRaw });
  const nonLocalRoster = fs.readFileSync(nonLocal.agentsFile, 'utf8');
  const nonLocalResult = await nonLocal.call('POST', '/api/workspaces/ws/archive');
  assert.equal(nonLocalResult.status, 409);
  assert.equal(nonLocalResult.body.code, 'window_not_local');
  assert.deepEqual(nonLocalResult.body.windows, ['terminal']);
  assert.equal(fs.readFileSync(nonLocal.agentsFile, 'utf8'), nonLocalRoster);
  assert.equal(nonLocal.ctx.manager.get('terminal').id, 'terminal');
  assert.deepEqual(archiveFiles(nonLocal), []);

  const unwritable = await fixture('write-failure');
  const unwritableRoster = fs.readFileSync(unwritable.agentsFile, 'utf8');
  const originalWrite = fs.writeFileSync;
  const failure = t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    if (String(file).includes(`${path.sep}workspace-archives${path.sep}`)) {
      originalWrite(file, 'partial archive', ...args.slice(1));
      throw new Error('disk full');
    }
    return originalWrite(file, ...args);
  });
  const failed = await unwritable.call('POST', '/api/workspaces/ws/archive');
  failure.mock.restore();
  assert.equal(failed.status, 500);
  assert.equal(failed.body.code, 'archive_write_failed');
  assert.equal(fs.readFileSync(unwritable.agentsFile, 'utf8'), unwritableRoster);
  const archiveDir = path.join(unwritable.dir, 'workspace-archives');
  assert.deepEqual(fs.existsSync(archiveDir) ? fs.readdirSync(archiveDir) : [], []);
  assert.equal(unwritable.ctx.manager.get('main').id, 'main');
  assert.equal(unwritable.ctx.manager.runtime('main').state, 'stopped');

  const removal = await fixture('remove-failure');
  const removeFailure = t.mock.method(removal.ctx.manager, 'remove', () => false);
  const removalFailed = await removal.call('POST', '/api/workspaces/ws/archive');
  removeFailure.mock.restore();
  assert.equal(removalFailed.status, 500);
  assert.deepEqual(JSON.parse(fs.readFileSync(removal.agentsFile, 'utf8')).agents.map(item => item.id), ['main']);
  assert.equal(removal.ctx.manager.get('main').id, 'main');
  assert.deepEqual((await removal.call('GET', '/api/workspace-archives')).body.archives, []);
});

test('workspace archive route rejects while a side window open is in flight', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-archive-opening-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaces = [
    { id: 'ws', displayName: 'Workspace', workDir: path.join(root, 'ws') },
    { id: 'spare', displayName: 'Spare', workDir: path.join(root, 'spare') },
  ];
  for (const workspace of workspaces) fs.mkdirSync(workspace.workDir, { recursive: true });
  const roster = [{ id: 'main', displayName: 'Main', workspace: 'ws', transport: 'local',
    runner: 'exec', exec: { command: '/bin/true' } }];
  const rosterStore = {
    roster,
    workspaces,
    commitRoster(nextRoster, nextWorkspaces, apply) {
      roster.splice(0, roster.length, ...nextRoster);
      workspaces.splice(0, workspaces.length, ...nextWorkspaces);
      apply(nextRoster);
    },
  };
  let release;
  let markEntered;
  const gate = new Promise((resolve) => { release = resolve; });
  const entered = new Promise((resolve) => { markEntered = resolve; });
  t.after(() => release());
  const sideQueue = createSideQueue({
    rosterStore,
    sides: {},
    openings: {
      fallbackWindow: () => 'main',
      async openSide() {
        markEntered();
        await gate;
        return { ok: true, status: 201, id: 'side' };
      },
    },
  });
  const app = express();
  app.use(express.json());
  app.use(createWorkspacesRouter({
    manager: {
      prepareRemove: () => ({ ok: true, saved: true }),
      runtime: () => ({ stop() {} }),
      remove: () => true,
    },
    rosterStore, validateConfig: validateAgents,
    config: { dbPath: path.join(root, 'data', 'test.db') }, sideQueue,
    mainAgent: { read: () => ({ workspace: 'spare' }) }, lifetick: { cancel() {} },
  }));
  const server = http.createServer(app);
  t.after(() => new Promise((resolve) => {
    if (server.closeAllConnections) server.closeAllConnections();
    server.close(resolve);
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const opening = sideQueue.place({ workspace: 'ws', parentId: 'main', thread: '正在开' });
  await entered;
  const before = JSON.stringify({ roster, workspaces });
  const response = await fetch(`${base}/api/workspaces/ws/archive`, { method: 'POST' });
  const body = await response.json();
  assert.equal(response.status, 409);
  assert.equal(body.code, 'workspace_queued');
  assert.equal(JSON.stringify({ roster, workspaces }), before);
  const archiveDir = path.join(root, 'data', 'workspace-archives');
  assert.deepEqual(fs.existsSync(archiveDir) ? fs.readdirSync(archiveDir) : [], []);
  release();
  assert.equal((await opening).ok, true);
});

test('workspace restore distinguishes active, missing, occupied, unreadable, and restored archives', async (t) => {
  const make = async (name, { active = true, avatar = null } = {}) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `workspace-restore-${name}-`));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const workDir = path.join(root, 'workspace');
    fs.mkdirSync(workDir, { recursive: true });
    const workspaces = [
      { id: 'ws', displayName: 'Workspace', workDir },
      { id: 'spare', displayName: 'Spare', workDir: path.join(root, 'spare') },
    ];
    fs.mkdirSync(workspaces[1].workDir);
    const raw = [{ id: 'main', displayName: 'Main', workspace: 'ws', transport: 'local', runner: 'exec', exec: { command: '/bin/true' } }];
    if (avatar) {
      fs.mkdirSync(path.dirname(workspaceAvatarPath(workDir)), { recursive: true });
      fs.writeFileSync(workspaceAvatarPath(workDir), avatar);
    }
    const booted = await boot(t, raw.map(agent => normalizeAgent(agent, workspaces)), {}, { workspaces, agents: raw });
    if (active) return { ...booted, root, workDir, workspaces, raw };
    const archived = await booted.call('POST', '/api/workspaces/ws/archive');
    return { ...booted, root, workDir, workspaces, raw, archiveId: archived.body.archive.id };
  };
  const state = (value) => {
    const directory = path.join(value.dir, 'workspace-archives');
    return {
      roster: fs.readFileSync(value.agentsFile, 'utf8'),
      archives: fs.existsSync(directory) ? fs.readdirSync(directory).sort().map(name => [
        name, fs.readFileSync(path.join(directory, name), 'utf8'),
      ]) : [],
    };
  };

  const active = await make('active');
  const activeRecord = createWorkspaceArchive({ dataDir: active.dir }).create({
    workspace: active.workspaces[0], workspaceIndex: 0, windows: active.raw, windowIndexes: [0],
    avatarPath: workspaceAvatarPath(active.workDir),
  });
  const activeBefore = state(active);
  const activeResult = await active.call('POST', `/api/workspace-archives/${activeRecord.id}/restore`);
  assert.equal(activeResult.status, 409);
  assert.equal(activeResult.body.code, 'already_active');
  assert.deepEqual(state(active), activeBefore);
  assert.equal((await active.call('GET', '/api/workspace-archives')).body.archives[0].active, true);

  const collision = await make('window-collision');
  const otherDir = path.join(collision.root, 'archived');
  fs.mkdirSync(otherDir);
  const collisionRecord = createWorkspaceArchive({ dataDir: collision.dir }).create({
    workspace: { id: 'archived-ws', displayName: 'Archived', workDir: otherDir }, workspaceIndex: 1,
    windows: [{ ...collision.raw[0], workspace: 'archived-ws' }], windowIndexes: [1],
    avatarPath: workspaceAvatarPath(otherDir),
  });
  const collisionBefore = state(collision);
  const collisionResult = await collision.call('POST', `/api/workspace-archives/${collisionRecord.id}/restore`);
  assert.equal(collisionResult.status, 409);
  assert.equal(collisionResult.body.code, 'already_active');
  assert.deepEqual(collisionResult.body.windows, ['main']);
  assert.deepEqual(state(collision), collisionBefore);

  const missing = await make('missing', { active: false });
  fs.renameSync(missing.workDir, `${missing.workDir}-away`);
  const missingBefore = state(missing);
  const missingResult = await missing.call('POST', `/api/workspace-archives/${missing.archiveId}/restore`);
  assert.equal(missingResult.status, 409);
  assert.equal(missingResult.body.code, 'workdir_missing');
  assert.deepEqual(state(missing), missingBefore);

  const occupied = await make('occupied', { active: false });
  assert.equal((await occupied.call('POST', '/api/workspaces', {
    displayName: 'Other', workDir: occupied.workDir,
  })).status, 201);
  const occupiedBefore = state(occupied);
  const occupiedResult = await occupied.call('POST', `/api/workspace-archives/${occupied.archiveId}/restore`);
  assert.equal(occupiedResult.status, 409);
  assert.equal(occupiedResult.body.code, 'workdir_taken');
  assert.deepEqual(state(occupied), occupiedBefore);

  const unreadable = await make('unreadable');
  const badId = crypto.randomUUID();
  const archiveDir = path.join(unreadable.dir, 'workspace-archives');
  fs.mkdirSync(archiveDir);
  fs.writeFileSync(path.join(archiveDir, `${badId}.json`), '{broken');
  const unreadableBefore = state(unreadable);
  const bad = await unreadable.call('POST', `/api/workspace-archives/${badId}/restore`);
  assert.equal(bad.status, 422);
  assert.equal(bad.body.code, 'archive_unreadable');
  assert.deepEqual(state(unreadable), unreadableBefore);
  const malformedId = crypto.randomUUID();
  fs.writeFileSync(path.join(archiveDir, `${malformedId}.json`), JSON.stringify({ version: 1 }));
  const malformedBefore = state(unreadable);
  const malformed = await unreadable.call('POST', `/api/workspace-archives/${malformedId}/restore`);
  assert.equal(malformed.status, 422);
  assert.equal(malformed.body.code, 'archive_unreadable');
  assert.deepEqual(state(unreadable), malformedBefore);

  const avatarFailure = await make('avatar-write-failure', { active: false, avatar: png(12, 12) });
  const avatarPath = workspaceAvatarPath(avatarFailure.workDir);
  const changedAvatar = png(13, 13);
  fs.writeFileSync(avatarPath, changedAvatar);
  const originalWrite = fs.writeFileSync;
  const failure = t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    const avatarTemp = path.join(path.dirname(avatarPath), `.${path.basename(avatarPath)}.`);
    if (String(file).startsWith(avatarTemp)) throw new Error('avatar disk full');
    return originalWrite(file, ...args);
  });
  const failed = await avatarFailure.call('POST', `/api/workspace-archives/${avatarFailure.archiveId}/restore`);
  failure.mock.restore();
  assert.equal(failed.status, 500);
  assert.equal(avatarFailure.ctx.manager.get('main'), null);
  assert.deepEqual(fs.readFileSync(avatarPath), changedAvatar);
  assert.equal(JSON.parse(fs.readFileSync(path.join(avatarFailure.dir, 'workspace-archives',
    `${avatarFailure.archiveId}.json`))).restoredAt, null);
});
test('archived workspaces are listed one page at a time by archive file time', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-archive-pages-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workDir = path.join(root, 'workspace');
  fs.mkdirSync(workDir, { recursive: true });
  const workspaces = [{ id: 'ws', displayName: 'Workspace', workDir }];
  const raw = [{ id: 'main', displayName: 'Main', workspace: 'ws', transport: 'local', runner: 'exec', exec: { command: '/bin/true' } }];
  const { call, dir } = await boot(t, raw.map(agent => normalizeAgent(agent, workspaces)), {}, { workspaces, agents: raw });

  const directory = path.join(dir, 'workspace-archives');
  const archives = createWorkspaceArchive({ dataDir: dir });
  const ids = [];
  for (let index = 0; index < 120; index += 1) {
    const record = archives.create({
      workspace: { ...workspaces[0], displayName: `Workspace ${index}` }, workspaceIndex: index,
      windows: [], windowIndexes: [], avatarPath: path.join(root, 'missing-avatar.png'),
    });
    ids.push(record.id);
    const at = new Date(1000000000000 + index * 1000);
    fs.utimesSync(path.join(directory, `${record.id}.json`), at, at);
  }

  const reads = [];
  const original = fs.readFileSync;
  fs.readFileSync = (target, ...rest) => {
    if (typeof target === 'string' && target.startsWith(directory)) reads.push(target);
    return original.call(fs, target, ...rest);
  };
  t.after(() => { fs.readFileSync = original; });

  const seen = [];
  let cursor = null, requests = 0;
  do {
    reads.length = 0;
    const listed = await call('GET', `/api/workspace-archives?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    requests += 1;
    assert.equal(listed.body.archives.length, Math.min(50, 120 - seen.length));
    assert.equal(reads.length, listed.body.archives.length);
    seen.push(...listed.body.archives.map(row => row.id));
    cursor = listed.body.nextCursor;
  } while (cursor);
  assert.equal(requests, 3);
  assert.deepEqual(seen, [...ids].reverse());
  assert.equal(new Set(seen).size, 120);
  assert.equal(seen.length, 120);

  const broken = await call('GET', '/api/workspace-archives?cursor=not-a-cursor');
  assert.equal(broken.status, 400);
  assert.equal(broken.body.code, 'invalid_cursor');
  const wrongShape = Buffer.from(JSON.stringify({ mtimeMs: 'recent', name: 'x.json' })).toString('base64url');
  const misshapen = await call('GET', `/api/workspace-archives?cursor=${wrongShape}`);
  assert.equal(misshapen.status, 400);
  assert.equal(misshapen.body.code, 'invalid_cursor');

  const unreadableId = ids[7], deletedId = ids[9];
  const originalStat = fs.statSync;
  t.mock.method(fs, 'statSync', (target, ...rest) => {
    if (String(target).endsWith(`${unreadableId}.json`)) throw Object.assign(new Error('disk'), { code: 'EIO' });
    if (String(target).endsWith(`${deletedId}.json`)) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    return originalStat.call(fs, target, ...rest);
  });
  const disturbed = await call('GET', '/api/workspace-archives?limit=200');
  assert.equal(disturbed.status, 200, JSON.stringify(disturbed.body));
  assert.equal(disturbed.body.archives.length, 119);
  assert.deepEqual(disturbed.body.archives.find(row => row.id === unreadableId), { id: unreadableId, unreadable: true });
  assert.equal(disturbed.body.archives.some(row => row.id === deletedId), false);
});
