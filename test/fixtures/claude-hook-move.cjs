'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fixture = require('./workspace-hooks.cjs');

const ROOT = '/api/workspaces/ws/hooks';
const PREVIEW = `${ROOT}/claude`;
const MOVE = `${PREVIEW}/move`;
const SETTINGS = '.claude/settings.json';
const LOCAL = '.claude/settings.local.json';
const MANIFEST = '.agents/hooks.json';
const SECRET = fixture.secret;
const command = (value, fields = {}) => ({ type: 'command', command: value, ...fields });
const group = (matcher, ...hooks) => ({ matcher, hooks });
const source = fixture.source;
const encoded = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');

function originals(h) {
  return Object.fromEntries([SETTINGS, LOCAL, MANIFEST].map(name => {
    try { return [name, { bytes: fs.readFileSync(h.file(name)), mode: fs.statSync(h.file(name)).mode & 0o7777 }]; }
    catch (error) { if (error.code === 'ENOENT') return [name, null]; throw error; }
  }));
}

function backups(h) {
  const directory = h.file('.mousecrew/hooks-backup');
  return fs.existsSync(directory) ? fs.readdirSync(directory).sort() : [];
}

function sameFile(a, b) {
  const normalized = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  return normalized(a) === normalized(b);
}

async function preview(h) {
  const result = await h.call('GET', PREVIEW);
  assert.equal(result.status, 200);
  return result.body;
}

async function move(h, fingerprint) { return h.call('POST', MOVE, { fingerprint }); }
function assertOpaque(body) { assert.equal(JSON.stringify(body).includes(SECRET), false); }

async function fingerprintCase(t, action) {
  for (const file of [SETTINGS, LOCAL, MANIFEST]) await t.test(file, async sub => {
    const h = await fixture(sub);
    h.json(SETTINGS, source({ Stop: [group('', command('move'))] }));
    h.json(LOCAL, source({ Stop: [group('', command('local'))] }));
    h.json(MANIFEST, { hooks: {} });
    if (action === 'create') fs.unlinkSync(h.file(file));
    const planned = await preview(h);
    if (action === 'delete') fs.unlinkSync(h.file(file));
    else if (action === 'change') fs.appendFileSync(h.file(file), ' ');
    else h.json(file, file === MANIFEST ? { hooks: {} } : source({}));
    const before = originals(h);
    const result = await move(h, planned.fingerprint);
    assert.equal(result.status, 409); assert.equal(result.body.code, 'changed_since_preview');
    assert.deepEqual(originals(h), before); assert.deepEqual(backups(h), []); assertOpaque(result.body);
  });
}

async function refusedLink(t, relative, kind) {
  const h = await fixture(t);
  h.json(SETTINGS, source({ Stop: [group('', command('move'))] }));
  h.json(LOCAL, source({ Stop: [group('', command('local'))] }));
  h.json(MANIFEST, { hooks: {} });
  fs.mkdirSync(h.file('.mousecrew/hooks-backup'), { recursive: true });
  const target = h.file(relative);
  fs.renameSync(target, `${target}.original`);
  const destination = kind === 'file' ? h.file('linked-target') : path.join(h.root, 'outside');
  if (kind === 'dir') {
    fs.mkdirSync(destination);
    fs.writeFileSync(path.join(destination, 'preserve'), SECRET);
  } else fs.writeFileSync(destination, encoded(source({ Stop: [group('', command('linked'))] })));
  const control = kind === 'dir' ? path.join(destination, 'preserve') : destination;
  const before = fs.readFileSync(control);
  fs.symlinkSync(destination, target, kind === 'dir' && process.platform === 'win32' ? 'junction' : kind);
  const planned = await preview(h);
  const result = await move(h, planned.fingerprint);
  assert.equal(result.status, 409); assert.equal(result.body.code, 'symlink_refused');
  assert.deepEqual(fs.readFileSync(control), before);
  assert.ok(fs.lstatSync(target).isSymbolicLink()); assertOpaque(result.body);
  if (relative !== '.mousecrew' && relative !== '.mousecrew/hooks-backup') assert.deepEqual(backups(h), []);
  else assert.deepEqual(fs.readdirSync(destination), ['preserve']);
}

module.exports = { fixture, ROOT, SETTINGS, LOCAL, MANIFEST, SECRET, command, group, source, encoded,
  originals, backups, sameFile, preview, move, assertOpaque, fingerprintCase, refusedLink };
