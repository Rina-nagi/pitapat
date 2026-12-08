import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkElectronLaunches } from './electron-launch-guard.mjs';

const child = 'import { spawnSync } from "node:child_process";\n';
const direct = child + 'spawnSync(require("electron"), [driver]);';
const shared = child + 'import { testElectron } from "./test-electron.mjs";\nspawnSync(testElectron(), [driver]);';
function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'electron-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function rejectsNewLaunch(t, contents, line) {
  const dir = fixture(t);
  writeFileSync(path.join(dir, 'good.mjs'), shared);
  writeFileSync(path.join(dir, 'new-bypass.test.mjs'), contents);
  assert.throws(() => checkElectronLaunches(dir), error => {
    assert.match(error.message, /Electron 启动绕过共用入口/);
    assert.ok(error.message.split('\n').includes('new-bypass.test.mjs:' + line), error.message);
    return true;
  });
}

test('all renderer Electron launch sites use the shared binary', () => {
  const launches = checkElectronLaunches(fileURLToPath(new URL('.', import.meta.url)));
  console.log('Electron binary acquisition sites: ' + launches.length);
});

test('a new direct launch reports its filename and line', t => {
  rejectsNewLaunch(t, '\n' + direct, 3);
});

const bypasses = [
  ['esm-default', 'import electron from "electron";\n' + child + 'spawnSync(electron, [driver]);', 1],
  ['esm-default-as', 'import { default as binary } from "electron";\n' + child + 'spawnSync(binary, [driver]);', 1],
  ['esm-namespace', 'import * as electron from "electron";\n' + child + 'spawnSync(electron.default, [driver]);', 1],
  ['require-space', child + 'spawnSync(require ("electron"), [driver]);', 2],
  ['require-newline-comment', child + 'spawnSync(require /* binary */\n  ("electron"), [driver]);', 2],
  ['require-renamed', 'import { createRequire as makeLoader } from "node:module";\n' + child + 'const load = makeLoader(import.meta.url);\nspawnSync(load("electron"), [driver]);', 4],
  ['binary-alias', child + 'const executable = require("electron");\nconst copied = executable;\nspawnSync(copied, [driver]);', 2],
  ['binary-assignment', child + 'let executable;\nexecutable = require("electron");\nspawnSync(executable, [driver]);', 3],
  ['dynamic-import-default', child + 'const { default: binary } = await import("electron");\nspawnSync(binary, [driver]);', 2],
  ['child-alias', 'import electron from "electron";\nimport { execFileSync as launch } from "node:child_process";\nlaunch(electron, [driver]);', 1],
  ['child-namespace', 'import electron from "electron";\nimport * as cp from "node:child_process";\ncp["spawnSync"](electron, [driver]);', 1],
  ['child-require', 'const cp = require("node:child_process");\nconst binary = require("electron");\ncp.spawn(binary, [driver]);', 2],
  ['child-destructure', 'const { execFile: launch } = require("child_process");\nlaunch(require("electron"), [driver]);', 2],
  ['env-array', child + 'const args = ["-i", require ("electron"), driver];\nspawnSync("/usr/bin/env", args);', 2],
  ['exec-template', 'import electron from "electron";\nimport { execSync } from "node:child_process";\nexecSync(`${electron} driver.cjs`);', 1],
  ['no-argument-array', child + 'spawnSync(require("electron"));', 2],
  ['hard-coded-app-path', child + 'spawnSync("/tmp/example/Electron.app/Contents/MacOS/Electron", []);', 2],
  ['hard-coded-dist-path', child + 'spawnSync("node_modules/electron/dist/electron", []);', 2],
  ['Node-side API import', 'import electron from "electron"; electron.app.whenReady();', 1],
  ['dynamic-without-launch', 'const { default: binary } = await import("electron");', 1],
];
for (const [name, contents, line] of bypasses) {
  test('an existing shared launch does not hide ' + name, t => rejectsNewLaunch(t, contents, line));
}

test('shared aliases, namespace calls, bindings and env arrays remain recognized', t => {
  const dir = fixture(t);
  writeFileSync(path.join(dir, 'shared.mjs'), child + `import { testElectron as background } from './test-electron.mjs';
import * as support from './test-electron.mjs';
const binary = background();
spawnSync(binary, [driver]);
const args = ['-i', support.testElectron(), driver];
spawnSync('/usr/bin/env', args);`);
  const launches = checkElectronLaunches(dir);
  assert.equal(launches.length, 2);
  assert.ok(launches.every(launch => launch.shared));
});

test('API-only drivers, comments and embedded source strings are not launch sites', t => {
  const dir = fixture(t);
  writeFileSync(path.join(dir, 'good.mjs'), shared);
  writeFileSync(path.join(dir, 'api-driver.cjs'), 'const { app, BrowserWindow } = require ("electron"); app.whenReady().then(() => new BrowserWindow({show:false}));');
  writeFileSync(path.join(dir, 'source.mjs'), '// spawnSync(require("electron"), []);\nconst source = ' + JSON.stringify(direct) + ';');
  assert.equal(checkElectronLaunches(dir).length, 1);
});

test('zero recognized launches is a broken scan, not a clean result', t => {
  const dir = fixture(t);
  writeFileSync(path.join(dir, 'not-source.txt'), direct);
  assert.throws(() => checkElectronLaunches(dir), /扫描坏了/);
});

test('unparseable source reports a broken scan instead of disappearing', t => {
  const dir = fixture(t);
  writeFileSync(path.join(dir, 'good.mjs'), shared);
  writeFileSync(path.join(dir, 'broken.mjs'), 'const = ;');
  assert.throws(() => checkElectronLaunches(dir), /扫描坏了.*broken\.mjs/);
});

test('non-driver CJS files remain Node-side code', t => {
  const dir = fixture(t);
  writeFileSync(path.join(dir, 'good.mjs'), shared);
  writeFileSync(path.join(dir, 'node-helper.cjs'), 'const binary = require("electron");');
  assert.throws(() => checkElectronLaunches(dir), error => {
    assert.ok(error.message.split('\n').includes('node-helper.cjs:1'), error.message);
    assert.match(error.message, /交给 Electron 跑的驱动请起名.*\*-driver\.cjs/);
    return true;
  });
});

test('a differently named function read only through toString is driver source', t => {
  const dir = fixture(t);
  writeFileSync(path.join(dir, 'good.mjs'), shared);
  writeFileSync(path.join(dir, 'serialized.mjs'), `const captureFrame = async function () {
  const { app } = require('electron'); await app.whenReady();
};
const source = '(' + captureFrame.toString() + ')()';`);
  assert.equal(checkElectronLaunches(dir).length, 1);
});

for (const [name, usage] of [
  ['called', 'captureFrame();'],
  ['passed', 'consume(captureFrame);'],
  ['aliased', 'const alias = captureFrame;'],
  ['returned', 'function read() { return captureFrame; }'],
  ['exported', 'export { captureFrame };'],
]) {
  test('a serialized function also ' + name + ' remains Node-side code', t => {
    rejectsNewLaunch(t, `const captureFrame = function () {
  return require('electron');
};
const source = captureFrame.toString();
${usage}`, 2);
  });
}

test('an exported function declaration is not serialization-only', t => {
  rejectsNewLaunch(t, `export const captureFrame = () => require('electron');
const source = captureFrame.toString();`, 1);
});

test('a named function expression cannot hide its ordinary outer binding', t => {
  rejectsNewLaunch(t, `const execute = function internalName() {
  internalName.toString(); return require('electron');
};
execute();`, 2);
});
