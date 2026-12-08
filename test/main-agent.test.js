'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMainAgent } = require('../src/lib/main-agent');

function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'main-agent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const windows = [];
  const spaces = [{ id: 'known' }, { id: 'empty' }];
  const owner = createMainAgent({ dataDir: dir, roster: () => windows, workspaces: () => spaces });
  return { dir, windows, spaces, owner, file: path.join(dir, 'main-agent.json') };
}

test('read distinguishes every main-agent problem and resolves exactly one live main window', (t) => {
  const r = rig(t);
  assert.deepEqual(r.owner.read(), { workspace: null, window: null, problem: 'missing' });
  fs.writeFileSync(r.file, '{bad');
  assert.deepEqual(r.owner.read(), { workspace: null, window: null, problem: 'invalid' });
  fs.writeFileSync(r.file, '[]');
  assert.deepEqual(r.owner.read(), { workspace: null, window: null, problem: 'invalid' });
  fs.writeFileSync(r.file, JSON.stringify({ workspace: 'gone' }));
  assert.deepEqual(r.owner.read(), { workspace: 'gone', window: null, problem: 'unknown_workspace' });
  fs.writeFileSync(r.file, JSON.stringify({ workspace: 'empty' }));
  assert.deepEqual(r.owner.read(), { workspace: 'empty', window: null, problem: 'no_window' });
  assert.deepEqual(r.owner.resolve({ allowEmpty: true }), {
    workspace: 'empty', window: null, problem: null, agent: null,
  });
  r.windows.push({ id: 'one', workspace: 'known' });
  fs.writeFileSync(r.file, JSON.stringify({ workspace: 'known' }));
  assert.deepEqual(r.owner.read(), { workspace: 'known', window: 'one', problem: null });
  r.windows.push({ id: 'side', workspace: 'known', side: { parent: 'one' } });
  assert.equal(r.owner.read().window, 'one', 'side windows do not make the main ambiguous');
  r.windows.push({ id: 'two', workspace: 'known' });
  assert.deepEqual(r.owner.read(), { workspace: 'known', window: null, problem: 'ambiguous' });
  r.windows.splice(1, 2);
  assert.deepEqual(r.owner.read(), { workspace: 'known', window: 'one', problem: null },
    'the roster is read live after startup');
});

test('a factory Companion window is not the main agent until the user selects it', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'main-agent-companion-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const owner = createMainAgent({
    dataDir: dir,
    roster: () => [{ id: 'companion', workspace: 'companion' }],
    workspaces: () => [{ id: 'companion', displayName: 'Companion' }],
  });
  assert.deepEqual(owner.read(), { workspace: null, window: null, problem: 'missing' });
});

test('without a main window the main agent resolves the most recently completed side', t => {
  const r = rig(t);
  r.windows.push(
    { id: 'old-side', workspace: 'known', side: {} },
    { id: 'new-side', workspace: 'known', side: {} },
  );
  fs.writeFileSync(r.file, JSON.stringify({ workspace: 'known' }));
  const owner = createMainAgent({ dataDir: r.dir, roster: () => r.windows,
    workspaces: () => r.spaces, manager: { runtime: id => ({ listSessions: () => ({ sessions: [{
      lastActiveAt: id === 'new-side' ? '2026-10-27T00:00:00Z' : '2026-10-26T00:00:00Z',
    }] }) }) } });
  assert.deepEqual(owner.read(), { workspace: 'known', window: 'new-side', problem: null });
});

test('write validates, persists, reads back, and null clears the setting', (t) => {
  const r = rig(t);
  r.windows.push({ id: 'one', workspace: 'known' });
  assert.equal(r.owner.write('gone').status, 400);
  assert.equal(fs.existsSync(r.file), false);
  assert.deepEqual(r.owner.write(' known '), {
    ok: true, status: 200, workspace: 'known', window: 'one', problem: null,
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(r.file, 'utf8')), { workspace: 'known' });
  assert.deepEqual(r.owner.write(null), {
    ok: true, status: 200, workspace: null, window: null, problem: 'missing',
  });
});

test('failed rename removes the temporary file and leaves the old setting intact', (t) => {
  const r = rig(t);
  r.windows.push({ id: 'one', workspace: 'known' });
  fs.writeFileSync(r.file, JSON.stringify({ workspace: 'empty' }));
  const failing = createMainAgent({
    dataDir: r.dir,
    roster: () => r.windows,
    workspaces: () => r.spaces,
    fileSystem: { ...fs, renameSync() { throw new Error('rename failed'); } },
  });
  assert.throws(() => failing.write('known'), /rename failed/);
  assert.deepEqual(JSON.parse(fs.readFileSync(r.file, 'utf8')), { workspace: 'empty' });
  assert.deepEqual(fs.readdirSync(r.dir).filter((name) => name.includes('.tmp')), []);
});

test('a companion workspace with several main windows resolves the live one and keeps ambiguity elsewhere', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'main-agent-live-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const windows = [
    { id: 'comp-a', workspace: 'companion' },
    { id: 'comp-b', workspace: 'companion' },
    { id: 'desk-a', workspace: 'desk' },
    { id: 'desk-b', workspace: 'desk' },
  ];
  const manager = { get: id => windows.find(window => window.id === id) || null,
    activeCompanionWindow: list => list.find(window => window.id === 'comp-b') || null };
  const owner = createMainAgent({ dataDir: dir,
    roster: () => windows, workspaces: () => [{ id: 'companion' }, { id: 'desk' }], manager });
  fs.writeFileSync(path.join(dir, 'main-agent.json'), JSON.stringify({ workspace: 'companion' }));
  assert.deepEqual(owner.read(), { workspace: 'companion', window: 'comp-b', problem: null });
  fs.writeFileSync(path.join(dir, 'main-agent.json'), JSON.stringify({ workspace: 'desk' }));
  assert.deepEqual(owner.read(), { workspace: 'desk', window: null, problem: 'ambiguous' });
  manager.activeCompanionWindow = () => null;
  fs.writeFileSync(path.join(dir, 'main-agent.json'), JSON.stringify({ workspace: 'companion' }));
  assert.deepEqual(owner.read(), { workspace: 'companion', window: null, problem: 'ambiguous' });
});
