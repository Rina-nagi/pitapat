const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { boot, normalizeAgent } = require('./routes-helpers.cjs');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const { holdWrite, failNextPublication } = require('./session-ledger-save-fixture.cjs');

async function archiveFixture(t) {
  const { root } = temporaryRoot(t);
  const beforeClose = [];
  let h;
  t.after(async () => {
    for (const release of beforeClose) release();
    const runtime = h?.ctx.manager.instances.get('tester');
    if (runtime) {
      assert.equal(h.ctx.manager.remove('tester'), true, 'fixture window is idle at cleanup');
      await runtime._sessionLedger.flush();
    }
  });
  const workspaces = [
    { id: 'target', displayName: 'Target', workDir: path.join(root, 'target') },
    { id: 'spare', displayName: 'Spare', workDir: path.join(root, 'spare') },
  ];
  for (const workspace of workspaces) fs.mkdirSync(workspace.workDir);
  const raw = [
    { id: 'tester', workspace: 'target', runner: 'claude', transport: 'local', claudeHome: path.join(root, 'claude') },
    { id: 'keeper', workspace: 'spare', transport: 'terminal', terminal: { adapter: 'none' } },
  ];
  h = await boot(t, raw.map(row => normalizeAgent(row, workspaces)), {}, { workspaces, agents: raw });
  t.after(() => fs.rmSync(h.dir, { recursive: true }));
  return { ...h, root: workspaces[0].workDir, beforeClose };
}

function archivedLedger(h) {
  const archiveRoot = path.join(h.root, '.mousecrew', 'archive');
  const [folder] = fs.readdirSync(archiveRoot);
  return path.join(archiveRoot, folder, 'runtime-session.json');
}

test('single-window archive commits the latest state and an old daily writer cannot recreate its source', async t => {
  const h = await archiveFixture(t);
  const runtime = h.ctx.manager.runtime('tester');
  runtime.ensureLocalSession();
  const recovery = runtime.backgroundLedger.recovery;
  recovery.snapshot({});
  runtime.backgroundLedger.update(runtime.localSessionId, { type: 'background:started', taskType: 'pi',
    taskId: 'cleanup-for-archive', description: 'archived background task' });
  runtime.backgroundLedger.stop(runtime);
  assert.equal(fs.existsSync(recovery.file), true, 'the archive has a real pending recovery record');
  const held = holdWrite(t, { rt: runtime, beforeClose: h.beforeClose });
  runtime._handleSignal({ type: 'commands:replace', commands: [{ name: 'first', execution: 'model' }] });
  await held.entered;
  runtime._handleSignal({ type: 'commands:replace', commands: [{ name: 'latest-for-archive', execution: 'model' }] });
  const response = await h.call('POST', '/api/agents/tester/archive');
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const file = archivedLedger(h);
  const read = name => JSON.parse(fs.readFileSync(path.join(path.dirname(file), name), 'utf8'));
  assert.equal(read('runtime-session.json').commands.items[0].name, 'latest-for-archive');
  assert.equal(read('window.json').runtime.commands.items[0].name, 'latest-for-archive');
  held.release();
  await runtime._sessionLedger.flush();
  assert.equal(fs.existsSync(file), true, 'archived ledger is present');
  assert.equal(fs.existsSync(runtime.sessionFile), false, 'the removed source does not reappear');
  assert.equal(h.ctx.manager.get('tester'), null);
  assert.equal(fs.existsSync(recovery.file), false, 'archive removes the recovery record');
});

for (const [kind, route] of [
  ['single-window', '/api/agents/tester/archive'],
  ['workspace', '/api/workspaces/target/archive'],
]) {
  test(`${kind} archive reports a ledger write failure, keeps the window, and succeeds on explicit retry`, async t => {
    const h = await archiveFixture(t);
    const runtime = h.ctx.manager.runtime('tester');
    runtime.ensureLocalSession();
    const before = fs.readFileSync(runtime.sessionFile);
    const rosterBefore = fs.readFileSync(h.agentsFile, 'utf8');
    runtime._handleSignal({ type: 'context', tokens: 321, window: 200000, sessionBytes: 1024, final: true });
    const fault = failNextPublication(t, { rt: runtime });
    let failed;
    try { failed = await h.call('POST', route); }
    finally { fault.restore(); }
    assert.equal(fault.count(), 1, 'the real ledger publication reached the failing filesystem boundary');
    assert.equal(failed.status, 500, JSON.stringify(failed.body));
    assert.equal(failed.body.code, 'session_save_failed');
    if (kind === 'workspace') {
      assert.deepEqual(failed.body.windows, ['tester']);
      assert.deepEqual(failed.body.systemCodes, { tester: 'EIO' });
    } else assert.equal(failed.body.systemCode, 'EIO');
    assert.equal(h.ctx.manager.runtime('tester'), runtime);
    assert.ok(h.ctx.manager.get('tester'));
    assert.equal(fs.readFileSync(h.agentsFile, 'utf8'), rosterBefore);
    assert.deepEqual(fs.readFileSync(runtime.sessionFile), before);
    const retried = await h.call('POST', route);
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal(h.ctx.manager.get('tester'), null);
    assert.equal(JSON.parse(fs.readFileSync(h.agentsFile, 'utf8')).agents.some(agent => agent.id === 'tester'), false);
    const saved = kind === 'workspace' ? runtime.sessionFile : archivedLedger(h);
    assert.equal(JSON.parse(fs.readFileSync(saved, 'utf8')).contextTokens, 321);
  });

  test(`${kind} archive preserves unreadable JSON bytes when startup could not move the broken ledger`, async t => {
    const h = await archiveFixture(t);
    const file = path.join(h.dir, 'session_tester.json');
    const broken = '{"unfinished":';
    fs.writeFileSync(file, broken);
    const rename = fs.renameSync;
    let failures = 0;
    const mock = t.mock.method(fs, 'renameSync', (from, to) => {
      if (from === file && String(to).startsWith(`${file}.corrupt-`)) {
        failures++;
        throw Object.assign(new Error('simulated broken-ledger move failure'), { code: 'EACCES' });
      }
      return rename(from, to);
    });
    let runtime;
    try { runtime = h.ctx.manager.runtime('tester'); }
    finally { mock.mock.restore(); }
    assert.equal(failures, 1, 'startup really attempted to preserve the invalid ledger');
    assert.equal(runtime.sessionFile, file);
    runtime._handleSignal({ type: 'context', tokens: 999, window: 200000, final: true });
    const response = await h.call('POST', route);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(h.ctx.manager.get('tester'), null);
    const saved = kind === 'workspace' ? file : archivedLedger(h);
    assert.equal(fs.readFileSync(saved, 'utf8'), broken, 'archive preserves the on-disk source, not new memory readings');
    if (kind === 'single-window') assert.equal(fs.existsSync(file), false);
  });
}
