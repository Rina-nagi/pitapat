// console-guard.test.js — the gate that makes "the server does not print to the
// console directly" un-bypassable. Any new console.* call (or `console` handed over
// as a default parameter) in src/ goes red here, naming the file and the line.
//
// Two named exceptions:
//   - src/lib/logbook.js: the mirror. The one place allowed to touch the console.
//   - src/server.js's `startup refused` line: it fires when the config cannot even be
//     read, so no logbook can exist yet. It must stay a bare console.error.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src');
const CONSOLE_CALL = /console\.(log|error|warn|info|debug)\s*\(/;
const CONSOLE_AS_VALUE = /=\s*console(?:\.(?:log|error|warn|info|debug))?\b/;

/** Lines that would violate the rule, in one source text. Exported shape: { line, text }. */
function scanSource(filename, text) {
  const hits = [];
  text.split('\n').forEach((lineText, index) => {
    if (CONSOLE_CALL.test(lineText) || CONSOLE_AS_VALUE.test(lineText)) {
      hits.push({ file: filename, line: index + 1, text: lineText.trim() });
    }
  });
  return hits;
}

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.name.endsWith('.js')) yield full;
  }
}

const ALLOW = [
  (hit) => hit.file.endsWith(path.join('src', 'lib', 'logbook.js')),
  (hit) => hit.file.endsWith(path.join('src', 'server.js')) && hit.text.includes('startup refused'),
];

test('no direct console printing anywhere in src/ (two named exceptions)', () => {
  const offenders = [];
  for (const file of walk(SRC)) {
    for (const hit of scanSource(file, fs.readFileSync(file, 'utf8'))) {
      if (!ALLOW.some((allowed) => allowed(hit))) offenders.push(hit);
    }
  }
  assert.deepEqual(offenders, [], offenders.map(
    (hit) => `${hit.file}:${hit.line}: ${hit.text}`,
  ).join('\n'));
});

test('the guard actually bites: planted violations are named with file and line', () => {
  const planted = scanSource('/tmp/fake-module.js', [
    "const x = 1;",
    "console.log('sneaky');",
    "function f(warn = console.warn) { return warn; }",
  ].join('\n'));
  assert.equal(planted.length, 2);
  assert.equal(planted[0].line, 2);
  assert.match(planted[0].text, /console\.log/);
  assert.equal(planted[1].line, 3);
  assert.match(planted[1].text, /console\.warn/);
});
