const { BRIDGED_CREW, BRIDGED_PUSH, DatabaseSync, TOKEN, assert, boot, build, fs, normalizeAgent, open, os, path, start, submittedOrder, test } = require('./routes-helpers.cjs');


test('opening an existing database adds project and review columns plus the snapshot table', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-migrate-'));
  const dbPath = path.join(dir, 'old.db');
  open(dbPath).close();

  const old = new DatabaseSync(dbPath);
  old.exec(`
    DROP TABLE order_revisions;
    ALTER TABLE work_orders DROP COLUMN frozen;
    ALTER TABLE work_orders DROP COLUMN audit_revision;
    ALTER TABLE projects DROP COLUMN prefix;
  `);
  old.close();

  const upgraded = open(dbPath);
  t.after(() => upgraded.close());
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const columns = upgraded.db.prepare('PRAGMA table_info(work_orders)').all().map((c) => c.name);
  assert.ok(columns.includes('audit_revision'));
  assert.ok(columns.includes('frozen'));
  const projectColumns = upgraded.db.prepare('PRAGMA table_info(projects)').all().map((c) => c.name);
  assert.ok(projectColumns.includes('prefix'));
  assert.ok(upgraded.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'order_revisions'").get());
});

test('order details expose the frozen revision and its immutable snapshot', async (t) => {
  const { call, ctx } = await boot(t);
  const id = await submittedOrder(call, ctx, 'visible');
  await call('POST', `/api/orders/${id}/accept`, { actor: 'auditor' });
  const shown = await call('GET', `/api/orders/${id}`);
  assert.equal(shown.body.frozen, 1);
  assert.equal(shown.body.audit_revision, 1);
  assert.equal(shown.body.revisions.length, 1);
  assert.equal(shown.body.revisions[0].commit_hash, 'commit-visible');
});

test('a group message reaches the group and names its author canonically', async (t) => {
  const { call } = await boot(t);
  const posted = await call('POST', '/api/group/post', { sender: 'backend', content: 'looking at it now', reDispatch: false });
  assert.equal(posted.status, 200);
  assert.equal(posted.body.sender, 'backend');

  const history = await call('GET', '/api/group/history?limit=10');
  const last = history.body.messages[history.body.messages.length - 1];
  assert.equal(last.content, 'looking at it now');
  assert.equal(JSON.parse(last.metadata).sender, 'backend');
});

test('agent status is reported for every crew member', async (t) => {
  const { call } = await boot(t);
  const s = (await call('GET', '/api/agents/status')).body;
  assert.deepEqual(Object.keys(s).sort(), ['auditor', 'backend', 'frontend']);
});

test('cold status reads persisted compactions without creating a runtime', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-cold-status-'));
  const dbPath = path.join(stateDir, 'test.db');
  const tokenFile = path.join(stateDir, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  const raw = [{
    id: 'probe', displayName: 'Probe', transport: 'local', runner: 'pi',
    workDir: stateDir, permissions: 'never',
    pi: { sessionDir: path.join(stateDir, 'pi-sessions') },
  }];
  const agents = raw.map(normalizeAgent);
  const config = {
    dbPath, archivePath: path.join(stateDir, 'archive.jsonl'),
    projectsDir: path.join(stateDir, 'projects'),
    projectDiscoveryFile: path.join(stateDir, 'project-discovery.json'),
    meetingsDir: path.join(stateDir, 'meetings'),
    telegramFile: path.join(stateDir, 'telegram.json'), tokenFile,
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false }, workspaces: [],
  };
  const first = build({ config, agents, roster: raw });
  try {
    const runtime = first.manager.runtime('probe');
    runtime._handleSignal({ type: 'session', sessionId: 'persisted-session' });
    for (let i = 0; i < 2; i++) {
      runtime._handleSignal({ type: 'compaction', phase: 'start', reason: 'manual' });
      runtime._handleSignal({
        type: 'compaction', phase: 'end', reason: 'manual', ok: true,
        tokensBefore: 100, tokensAfter: 50,
      });
    }
    assert.equal(runtime.status().compactions, 2);
  } finally {
    first.manager.destroyAll();
    first.meetings.detach();
    first.projectDocuments.detach();
    first.hub.detach();
    first.dispatcher.detach();
    first.lifetick.stop();
    first.telegram.destroy?.();
    first.store.close();
  }

  const { call, ctx } = await boot(t, agents, { dbPath }, raw);
  assert.equal(ctx.manager.instances.size, 0);
  const single = await call('GET', '/api/agents/probe/status');
  const all = await call('GET', '/api/agents/status');
  assert.equal(single.status, 200);
  assert.equal(single.body.compactions, 2);
  assert.equal(all.status, 200);
  assert.equal(all.body.probe.compactions, 2);
  assert.equal(ctx.manager.instances.size, 0);
});

test('presence only accepts crew members that are actually terminal agents', async (t) => {
  const { call } = await boot(t);
  const r = await call('POST', '/api/agents/presence', {
    agents: { backend: { state: 'busy' }, 'not-on-the-roster': { state: 'idle' } },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.accepted, ['backend']);
  const s = (await call('GET', '/api/agents/status')).body;
  assert.equal(s.backend.state, 'busy');
  assert.ok(!('not-on-the-roster' in s));

  // A window registered over the bridge counts the same way: it reports itself.
  const push = await call('POST', '/api/group/roster', { device: 'dev-a', entries: [
    { id: 'mouseb', mouse: 'mouseb', name: 'B鼠', kind: 'main', thread: null, collected: false },
  ] });
  assert.equal(push.status, 200);
  const r2 = await call('POST', '/api/agents/presence', {
    agents: { mouseb: { state: 'idle' }, 'not-on-the-roster': { state: 'idle' } },
  });
  assert.deepEqual(r2.body.accepted, ['mouseb']);
  const s2 = (await call('GET', '/api/agents/status')).body;
  assert.equal(s2.mouseb.state, 'idle');
  assert.equal(s2.mouseb.online, true, '登记来的条目由自家设备的活动判在线');
});

test('bridged roster: 推上来的名册登记在内存里，名册认得到、工作区列表不多、agents.json 逐字不变', async (t) => {
  const { call, ctx, dir } = await boot(t, BRIDGED_CREW);
  const agentsBefore = fs.readFileSync(path.join(dir, 'agents.json'), 'utf8');
  const push = await call('POST', '/api/group/roster', { device: 'dev-a', entries: BRIDGED_PUSH });
  assert.equal(push.status, 200);
  assert.deepEqual(push.body, { ok: true, accepted: ['mouseb', 'mouseb-s1234abc'], rejected: [], origins: { mouseb: null } });

  const roster = (await call('GET', '/api/roster?group=app')).body.roster;
  const main = roster.find(row => row.id === 'mouseb');
  assert.deepEqual({ name: main.name, kind: main.kind, thread: main.thread, collected: main.collected, mouse: main.mouse },
    { name: 'B鼠', kind: 'main', thread: null, collected: false, mouse: 'mouseb' });
  const side = roster.find(row => row.id === 'mouseb-s1234abc');
  assert.deepEqual({ name: side.name, kind: side.kind, thread: side.thread, collected: side.collected, mouse: side.mouse },
    { name: 'B鼠 · 实验线', kind: 'side', thread: '实验线', collected: false, mouse: 'mouseb' });

  const spaces = (await call('GET', '/api/workspaces')).body.workspaces;
  assert.ok(!spaces.some(space => space.id === 'mouseb' || space.homeIdentity?.id === 'mouseb'));

  assert.equal(ctx.identity.displayNameOf('mouseb'), 'B鼠');
  assert.equal(ctx.identity.displayNameOf('mouseb-s1234abc'), 'B鼠 · 实验线');
  assert.equal(ctx.workspace.get('mouseb')?.id, 'mouseb');

  const status = (await call('GET', '/api/agents/status')).body;
  assert.equal(status.mouseb.online, true);
  assert.equal(status['mouseb-s1234abc'].online, true);

  assert.equal(fs.readFileSync(path.join(dir, 'agents.json'), 'utf8'), agentsBefore,
    '登记只进内存，名册文件一个字没动');
});