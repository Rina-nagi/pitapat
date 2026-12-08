const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const FileBrowser = require('../src/lib/file-browser');
const fileLocation = require('../src/lib/file-locations');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-locations-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaces = [{ id: 'one', workDir: root, displayName: 'One' }];
  const options = { getWorkspaces: () => workspaces, projectsDir: root, homeDir: root };
  return { root, workspaces, options, files: new FileBrowser(options) };
}

const missing = error => error.code === 'location_not_found' && error.statusCode === 404;

test('location roots preserve projects, home and live workspace identities through FileBrowser', t => {
  const { root, workspaces, options, files } = fixture(t);
  for (const location of ['projects', 'home', 'workspace:one']) {
    assert.deepEqual(fileLocation(location, options), { id: location, root });
    assert.deepEqual(files.location(location), { id: location, root });
  }
  workspaces.push({ id: 'late', workDir: path.join(root, 'late') });
  assert.equal(files.location('workspace:late').root, path.join(root, 'late'));
  assert.throws(() => files.location('workspace:missing'), missing);
  assert.deepEqual(files.locations().map(item => item.id), ['workspace:one', 'workspace:late', 'projects']);
});

test('native disk locations read files without entering the listed locations', t => {
  const { root, files } = fixture(t);
  fs.writeFileSync(path.join(root, 'note.md'), 'native disk bytes');
  if (process.platform !== 'win32') {
    assert.equal(files.location('disk').root, '/');
    assert.equal(files.read('disk', path.join(root, 'note.md').slice(1)).content, 'native disk bytes');
    for (const location of ['disk:C', 'disk:c', 'disk:D']) assert.throws(() => files.location(location), missing);
  } else {
    assert.throws(() => files.location('disk'), missing);
    for (const drive of ['C', 'D']) {
      const driveRoot = `${drive}:\\`;
      if (!fs.existsSync(driveRoot)) { assert.throws(() => files.location(`disk:${drive}`), missing); continue; }
      const dir = fs.mkdtempSync(path.join(driveRoot, 'mousecrew-locations-'));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const target = path.join(dir, 'note.md'); fs.writeFileSync(target, `drive ${drive}`);
      for (const letter of [drive, drive.toLowerCase()]) {
        assert.deepEqual(files.location(`disk:${letter}`), { id: `disk:${letter}`, root: driveRoot });
        assert.equal(files.read(`disk:${letter}`, path.relative(driveRoot, target)).content, `drive ${drive}`);
      }
    }
    const absent = 'ZYXWVUTSRQPONMLKJIHGFEDCBA'.split('').find(drive => !fs.existsSync(`${drive}:\\`));
    assert.ok(absent, 'fixture needs an absent drive');
    assert.throws(() => files.location(`disk:${absent}`), missing);
  }
  for (const location of ['disk:', 'disk:CC', 'disk:1', 'disk:C:', 'disk:C/', 'disk://server/share']) assert.throws(() => files.location(location), missing);
  assert.deepEqual(files.locations().map(item => item.id), ['workspace:one', 'projects']);
});
