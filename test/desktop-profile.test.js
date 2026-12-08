const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ProfileService = require('../desktop/main/ProfileService');
const avatarPngError = require('../kit/avatarPng');
const readProfile = require('../kit/profile');

const ROOT = path.join(__dirname, '..');

function png(width, height, extraBytes = 0) {
  const bytes = Buffer.alloc(33 + extraBytes);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'ascii');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

test('profile name and avatar persist through the authoritative read method', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-profile-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const service = new ProfileService(directory);

  const initial = service.getProfile();
  assert.equal(initial.name, 'Pitapat');
  assert.deepEqual(fs.readdirSync(directory), []);
  assert.equal(initial.avatar, null);
  assert.match(initial.version, /^[0-9a-f]{64}$/);
  assert.deepEqual(service.setProfileName('  Aster  '), {
    name: 'Aster', avatar: null,
    version: readProfile(directory).version,
  });
  assert.notEqual(readProfile(directory).version, initial.version);
  const avatar = png(64, 32);
  const saved = service.setProfileAvatar(new Uint8Array(avatar));
  assert.equal(saved.name, 'Aster');
  assert.equal(saved.avatar, `data:image/png;base64,${avatar.toString('base64')}`);
  assert.notEqual(saved.version, initial.version);
  assert.deepEqual(new ProfileService(directory).getProfile(), saved);
  const cleared = service.clearProfileAvatar();
  assert.equal(cleared.name, 'Aster');
  assert.equal(cleared.avatar, null);
  assert.notEqual(cleared.version, saved.version);
  assert.equal(fs.existsSync(path.join(directory, 'avatar.png')), false);
});

test('profile avatars use the shared PNG, dimensions, and byte limits', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-profile-validation-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const service = new ProfileService(directory);
  const cases = [
    [Buffer.from('not-png'), 'avatar must be a PNG'],
    [png(1025, 1), 'avatar dimensions must be between 1 and 1024 pixels'],
    [Buffer.alloc(avatarPngError.MAX_BYTES + 1), 'avatar must not exceed 1MB'],
  ];

  for (const [bytes, message] of cases) {
    assert.equal(avatarPngError(bytes), message);
    assert.throws(() => service.setProfileAvatar(bytes), new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  assert.equal(avatarPngError(png(1024, 1024)), null);
});

function profileFixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-sidebar-profile-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const service = new ProfileService(directory);
  service.setProfileName('Original person'); service.setProfileAvatar(png(32, 16));
  const files = () => Object.fromEntries(fs.readdirSync(directory).sort().map(name => [name, fs.readFileSync(path.join(directory, name))]));
  return { directory, service, files, sidebar: () => new ProfileService(directory).getSidebarProfile().value };
}

test('upgrade defaults to synced without rewriting or adding any profile files', t => {
  const h = profileFixture(t), before = h.files(), state = h.sidebar();
  assert.equal(state.synced, true); assert.equal(state.error, null);
  assert.equal(state.profile.name, h.service.getProfile().name); assert.equal(state.profile.avatar, h.service.getProfile().avatar);
  assert.deepEqual(h.files(), before);
  assert.deepEqual(Object.keys(readProfile(h.directory, { includeAvatar: false, includeRevision: true })).sort(), ['avatarRevision', 'name', 'version']);
});

test('synced edits from either surface use the original profile, including avatar removal', t => {
  const h = profileFixture(t);
  h.service.setProfileName('Settings person'); assert.equal(h.sidebar().profile.name, 'Settings person');
  assert.equal(h.service.setSidebarName('Sidebar person').ok, true); assert.equal(h.service.getProfile().name, 'Sidebar person');
  const avatar = png(12, 13); h.service.setSidebarAvatar(avatar);
  assert.equal(h.service.getProfile().avatar, `data:image/png;base64,${avatar.toString('base64')}`);
  h.service.clearSidebarAvatar(); assert.equal(h.service.getProfile().avatar, null);
  h.service.setProfileAvatar(png(20, 21)); assert.equal(h.sidebar().profile.avatar, h.service.getProfile().avatar);
  h.service.clearProfileAvatar(); assert.equal(h.sidebar().profile.avatar, null);
});

test('unchecking snapshots both fields atomically; each surface then changes only its own files across restart', t => {
  const h = profileFixture(t), before = h.files(), original = h.service.getProfile();
  assert.equal(h.service.setProfileSync(false).ok, true);
  assert.deepEqual(h.sidebar().profile, { name: original.name, avatar: original.avatar });
  assert.equal(h.sidebar().synced, false);
  for (const name of ['profile.json', 'avatar.png']) assert.deepEqual(h.files()[name], before[name]);
  h.service.setSidebarName('Independent sidebar'); h.service.setSidebarAvatar(png(8, 9));
  for (const name of ['profile.json', 'avatar.png']) assert.deepEqual(h.files()[name], before[name]);
  const sidebarBytes = h.files()['sidebar-profile.json'];
  h.service.setProfileName('Independent person'); h.service.setProfileAvatar(png(11, 12));
  assert.deepEqual(h.files()['sidebar-profile.json'], sidebarBytes);
  assert.equal(h.sidebar().synced, false); assert.equal(h.sidebar().profile.name, 'Independent sidebar');
  assert.notEqual(h.sidebar().profile.avatar, h.service.getProfile().avatar);
  h.service.setProfileSync(false); assert.deepEqual(h.files()['sidebar-profile.json'], sidebarBytes);
  h.service.clearProfileAvatar(); assert.deepEqual(h.files()['sidebar-profile.json'], sidebarBytes);
  const userBytes = h.files()['profile.json']; h.service.clearSidebarAvatar();
  assert.equal(h.sidebar().profile.avatar, null); assert.deepEqual(h.files()['profile.json'], userBytes);
});

test('reenabling uses my profile, discards the independent sidebar and persists across restart', t => {
  const h = profileFixture(t); h.service.setProfileSync(false); h.service.setSidebarName('Discarded');
  h.service.setSidebarAvatar(png(1, 2)); h.service.setProfileName('Canonical person');
  const before = h.files(); assert.equal(h.service.setProfileSync(true).ok, true);
  assert.equal(h.sidebar().synced, true); assert.equal(h.sidebar().profile.name, 'Canonical person');
  assert.equal(h.sidebar().profile.avatar, h.service.getProfile().avatar);
  assert.deepEqual(JSON.parse(h.files()['sidebar-profile.json']), { synced: true });
  for (const name of ['profile.json', 'avatar.png']) assert.deepEqual(h.files()[name], before[name]);
});

test('failed detach, independent edits and reattach preserve every committed byte and report structured errors', t => {
  const h = profileFixture(t), rename = fs.renameSync;
  const fail = action => {
    const before = h.files();
    fs.renameSync = (from, to) => { if (to === h.service.sidebarFile) throw Error('fixture disk failure'); return rename(from, to); };
    let reply;
    try { reply = action(); } finally { fs.renameSync = rename; }
    assert.equal(reply.ok, false); assert.equal(typeof reply.error.code, 'string'); assert.equal(typeof reply.error.message, 'string');
    assert.deepEqual(h.files(), before);
  };
  fail(() => h.service.setProfileSync(false)); assert.equal(h.sidebar().synced, true);
  h.service.setProfileSync(false);
  fail(() => h.service.setSidebarName('Not saved'));
  fail(() => h.service.setSidebarAvatar(png(2, 3)));
  fail(() => h.service.clearSidebarAvatar());
  fail(() => h.service.setProfileSync(true)); assert.equal(h.sidebar().synced, false);
});

test('bad settings display my profile with a warning without rewriting; invalid input never changes files', t => {
  const h = profileFixture(t);
  for (const contents of ['{', '{"synced":"false"}', '{"synced":false,"name":"Desk","avatar":"not-png"}']) {
    fs.writeFileSync(h.service.sidebarFile, contents); const before = h.files();
    assert.equal(h.sidebar().synced, true); assert.equal(h.sidebar().error.code, 'sidebar_profile_unreadable');
    assert.equal(h.sidebar().profile.name, h.service.getProfile().name); assert.deepEqual(h.files(), before);
  }
  h.service.setProfileSync(false); const before = h.files();
  for (const action of [() => h.service.setProfileSync('false'), () => h.service.setSidebarName(''), () => h.service.setSidebarAvatar(Buffer.from('bad'))]) {
    assert.equal(action().ok, false); assert.deepEqual(h.files(), before);
  }
});

test('preload exposes profile reads and writes through dedicated IPC channels', async () => {
  const source = fs.readFileSync(path.join(ROOT, 'desktop', 'preload', 'index.js'), 'utf8');
  const calls = [], listeners = new Map(), removed = [];
  let api;
  vm.runInNewContext(source, {
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
      ipcRenderer: { invoke: (...args) => { calls.push(args); }, on: (name, listener) => listeners.set(name, listener), removeListener: (...args) => removed.push(args) },
    }),
  });
  const bytes = new Uint8Array([1, 2, 3]);
  let changed = 0;
  const unsubscribe = api.onProfileChanged(() => { changed++; });
  const listener = listeners.get('profile:changed'); listener({});
  assert.equal(changed, 1); unsubscribe();
  assert.deepEqual(removed, [['profile:changed', listener]]);
  await api.getProfile();
  await api.setProfileName('Aster');
  await api.setProfileAvatar(bytes);
  await api.clearProfileAvatar();
  await api.getSidebarProfile();
  await api.setSidebarName('Desk');
  await api.setSidebarAvatar(bytes);
  await api.clearSidebarAvatar();
  await api.setProfileSync(false);
  assert.deepEqual(calls, [
    ['profile:get'], ['profile:set-name', 'Aster'], ['profile:set-avatar', bytes], ['profile:clear-avatar'],
    ['profile:get-sidebar'], ['profile:set-sidebar-name', 'Desk'], ['profile:set-sidebar-avatar', bytes], ['profile:clear-sidebar-avatar'], ['profile:set-sync', false],
  ]);
});
