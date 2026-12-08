import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { assertIsolatedHome } = require('./hub-sample-driver.cjs');
const home = userInfo().homedir;
const swapped = value => value.replace(/[a-zA-Z]/g, char => char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase());
function inHome(value, check) {
  const previous = process.env.HOME;
  try { process.env.HOME = value; check(); }
  finally { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; }
}
function temporary(t) {
  const directory = mkdtempSync(path.join(tmpdir(), 'hub-isolation-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('Hub isolation rejects the account home without starting Electron', () => {
  inHome(home, () => assert.throws(assertIsolatedHome, /HOME 是真家或在真家之下/));
});

for (const [description, value] of [
  ['parent of the account home', path.dirname(home)],
  ['filesystem root', path.parse(home).root],
  ['account home with trailing separator', home + path.sep],
  ['account home with dot segment', home + path.sep + '.' + path.sep],
]) test(`Hub isolation rejects the ${description} without starting Electron`, () => {
  inHome(value, () => assert.throws(assertIsolatedHome, /HOME 是真家或在真家之下/));
});

test('Hub isolation rejects a case alias of the account home without starting Electron', () => {
  const alias = swapped(home);
  inHome(alias, () => assert.throws(assertIsolatedHome, existsSync(alias) ? /HOME 是真家或在真家之下/ : /ENOENT/));
});

test('Hub isolation rejects an existing account-home descendant without starting Electron', () => {
  const child = readdirSync(home, { withFileTypes: true }).find(entry => entry.isDirectory());
  assert.ok(child, 'account home has an existing child directory');
  inHome(path.join(home, child.name), () => assert.throws(assertIsolatedHome, /HOME 是真家或在真家之下/));
});

test('Hub isolation rejects a case alias of an existing account-home descendant without starting Electron', () => {
  const child = readdirSync(home, { withFileTypes: true }).find(entry => entry.isDirectory());
  assert.ok(child, 'account home has an existing child directory');
  const alias = swapped(path.join(home, child.name));
  inHome(alias, () => assert.throws(assertIsolatedHome, existsSync(alias) ? /HOME 是真家或在真家之下/ : /ENOENT/));
});

test('Hub isolation rejects a symlink to the account home without starting Electron', t => {
  const alias = path.join(temporary(t), 'alias'); symlinkSync(home, alias, process.platform === 'win32' ? 'junction' : 'dir');
  inHome(alias, () => assert.throws(assertIsolatedHome, /HOME 是真家或在真家之下/));
});

test('Hub isolation accepts a normal temporary home without any tool directory prefix', t => {
  inHome(temporary(t), () => assert.doesNotThrow(assertIsolatedHome));
});

test('Hub isolation remains the first operation in parent and child scene entrypoints', () => {
  const parent = readFileSync(new URL('./hub-samples.mjs', import.meta.url), 'utf8');
  const child = readFileSync(new URL('./hub-sample-driver.cjs', import.meta.url), 'utf8');
  assert.match(parent, /export async function renderHubSamples\(repo, output\) \{\s+assertIsolatedHome\(\);/);
  assert.match(child, /module\.exports = async function \(\{ scene, output \}\) \{\s+assertIsolatedHome\(\);/);
});
