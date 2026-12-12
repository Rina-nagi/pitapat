const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const buildNotch = require('../desktop/scripts/build-notch.cjs');

function notchSource(t) {
  const notch = fs.mkdtempSync(path.join(os.tmpdir(), 'notch-'));
  t.after(() => fs.rmSync(notch, { recursive: true, force: true }));
  fs.mkdirSync(path.join(notch, 'Sources/MousecrewNotch'), { recursive: true });
  fs.writeFileSync(path.join(notch, 'Package.swift'), '// package');
  fs.writeFileSync(path.join(notch, 'Package.resolved'), '{}');
  fs.writeFileSync(path.join(notch, 'Sources/MousecrewNotch/main.swift'), 'print("hi")');
  return notch;
}

function fakeSwift(notch, { fail = false } = {}) {
  const calls = [];
  const bin = path.join(notch, '.build/arm64-apple-macosx/release');
  const run = (command, args) => {
    calls.push([command, ...args]);
    if (fail) return { status: 1, stdout: '', stderr: 'error: could not fetch DynamicNotchKit' };
    if (args.includes('--show-bin-path')) return { status: 0, stdout: `${bin}\n`, stderr: '' };
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'MousecrewNotch'), `built ${calls.length}`);
    return { status: 0, stdout: '', stderr: '' };
  };
  return { calls, run };
}

test('the notch helper is only built on a Mac', t => {
  const notch = notchSource(t);
  const swift = fakeSwift(notch);
  for (const platform of ['win32', 'linux']) assert.equal(buildNotch({ platform, notch, run: swift.run }), 'skipped');
  assert.equal(swift.calls.length, 0);
});

test('a failed notch build leaves no stale helper and does not fail the app build', t => {
  const notch = notchSource(t);
  const output = path.join(notch, 'dist/MousecrewNotch');
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, 'stale helper from older sources');
  const warnings = [];
  t.mock.method(console, 'warn', message => warnings.push(message));
  assert.equal(buildNotch({ platform: 'darwin', notch, run: fakeSwift(notch, { fail: true }).run }), 'failed');
  assert.equal(fs.existsSync(output), false);
  assert.match(warnings.join('\n'), /top capsule.*could not fetch DynamicNotchKit/);
});

test('the notch helper is built for arm64 into dist and rebuilt only when its sources change', t => {
  const notch = notchSource(t);
  const output = path.join(notch, 'dist/MousecrewNotch');
  t.mock.method(console, 'log', () => {});
  const swift = fakeSwift(notch);
  assert.equal(buildNotch({ platform: 'darwin', notch, run: swift.run }), 'built');
  if (process.platform !== 'win32') assert.ok(fs.statSync(output).mode & 0o111);
  const build = swift.calls[0];
  assert.deepEqual(build.slice(0, 6), ['swift', 'build', '-c', 'release', '--arch', 'arm64']);
  assert.ok(build.slice(build.indexOf('--scratch-path') + 1)[0].startsWith(notch));
  assert.ok(build.slice(build.indexOf('--cache-path') + 1)[0].startsWith(notch));
  const calls = swift.calls.length;
  assert.equal(buildNotch({ platform: 'darwin', notch, run: swift.run }), 'current');
  assert.equal(swift.calls.length, calls);
  fs.writeFileSync(path.join(notch, 'Sources/MousecrewNotch/main.swift'), 'print("changed")');
  assert.equal(buildNotch({ platform: 'darwin', notch, run: swift.run }), 'built');
  assert.ok(swift.calls.length > calls);
  fs.rmSync(output);
  assert.equal(buildNotch({ platform: 'darwin', notch, run: swift.run }), 'built');
});
