const { assert, boot, fs, normalizeAgent, os, path, test } = require('./routes-helpers.cjs');
const CompanionActive = require('../src/lib/companion-active');
const { selectMouseWindow } = require('../src/lib/mouse-window-target');

async function start(t, { companionWindows = ['companion-a', 'companion-b'], workRow = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-active-listed-'));
  const dir = (name) => {
    const directory = path.join(root, name);
    fs.mkdirSync(directory, { recursive: true });
    return directory;
  };
  const workspaces = [
    { id: 'companion', displayName: 'Companion', workDir: dir('companion'), companion: true },
    { id: 'work', displayName: 'Work', workDir: dir('work'), ...workRow },
  ];
  const raw = [
    ...companionWindows.map(id => ({ id, displayName: id, workspace: 'companion' })),
    ...(companionWindows.length ? [{ id: 'companion-side', displayName: 'companion-side', workspace: 'companion',
      side: { parent: companionWindows[0], branch: 'topic', parentThread: 'topic', collected: false } }] : []),
    { id: 'work-main', displayName: 'Work', workspace: 'work' },
  ].map(row => ({ ...row, transport: 'local', runner: 'exec', exec: { command: '/bin/true' } }));
  const app = await boot(t, raw.map(agent => normalizeAgent(agent, workspaces)), {}, { workspaces, agents: raw });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const listed = async () => {
    const result = await app.call('GET', '/api/workspaces');
    assert.equal(result.status, 200);
    return Object.fromEntries(result.body.workspaces.map(row => [row.id, row]));
  };
  const reopenWith = (windowId) => {
    fs.writeFileSync(path.join(app.dir, 'companion-active.json'), JSON.stringify({ windowId }));
    new CompanionActive({ manager: app.ctx.manager, workspace: app.ctx.workspace, directory: app.dir, logbook: app.ctx.logbook });
  };
  const groupPick = () => selectMouseWindow(
    app.ctx.manager.list().filter(window => window.workspace === 'companion'), app.ctx.manager)?.id;
  return { app, listed, reopenWith, groupPick };
}

test('with nothing recorded the companion row names its first main window, and other workspaces have no such field', async (t) => {
  const { listed, groupPick } = await start(t, { workRow: { activeMain: 'work-main' } });
  const rows = await listed();
  assert.equal(rows.companion.activeMain, 'companion-a');
  assert.equal(rows.companion.activeMain, groupPick());
  assert.equal(Object.hasOwn(rows.work, 'activeMain'), false);
});

test('a recorded second main is the one listed, the same window a group call to Companion reaches', async (t) => {
  const { listed, reopenWith, groupPick } = await start(t);
  reopenWith('companion-b');
  const rows = await listed();
  assert.equal(rows.companion.activeMain, 'companion-b');
  assert.equal(groupPick(), 'companion-b');
});

test('with nothing recorded, renaming the second main to Companion still lists and group-calls the first main', async (t) => {
  const { app, listed } = await start(t);
  const renamed = await app.call('PATCH', '/api/agents/companion-b', { displayName: 'Companion' });
  assert.equal(renamed.status, 200);
  assert.equal(app.ctx.manager.get('companion-b').displayName, 'Companion');
  assert.deepEqual(app.ctx.manager.list().filter(window => window.workspace === 'companion' && !window.side)
    .map(window => window.id), ['companion-a', 'companion-b']);
  assert.equal((await listed()).companion.activeMain, 'companion-a');
  assert.deepEqual(app.ctx.identity.computeMentionTargets('@Companion roster first', 'human', {}, [], app.ctx.manager),
    ['companion-a']);
});

test('with nothing recorded the first main comes from the roster, not from the order a caller passes', async (t) => {
  const { app } = await start(t);
  const manager = app.ctx.manager;
  const mains = manager.list().filter(window => window.workspace === 'companion');
  const reversed = [...mains].reverse();
  const picked = manager.activeCompanionWindow(reversed);
  assert.equal(picked?.id, 'companion-a');
  assert.ok(reversed.includes(picked), 'the caller gets back its own window object');
});

for (const [label, recorded] of [['a side window', 'companion-side'], ['a window that no longer exists', 'gone']]) {
  test(`a record pointing at ${label} falls back to the first main window`, async (t) => {
    const { listed, reopenWith } = await start(t);
    reopenWith(recorded);
    assert.equal((await listed()).companion.activeMain, 'companion-a');
  });
}

test('a companion workspace without any window lists no active main', async (t) => {
  const { listed } = await start(t, { companionWindows: [] });
  assert.equal((await listed()).companion.activeMain, null);
});

test('the workspace returned by a rename carries the active main too', async (t) => {
  const { app, reopenWith } = await start(t);
  reopenWith('companion-b');
  const renamed = await app.call('PATCH', '/api/workspaces/companion', { displayName: 'Together' });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.workspace.displayName, 'Together');
  assert.equal(renamed.body.workspace.activeMain, 'companion-b');
});
