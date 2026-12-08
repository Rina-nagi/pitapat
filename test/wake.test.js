const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const collect = require('../kit/core/wake/collect');
const once = require('../kit/core/wake/once');
const orderWakeContext = require('../kit/core/wake/order');
const render = require('../kit/core/wake/render');
const perms = require('./permission-fixture');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wake-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function item(name, itemPath, mode = 'file', maxBytes = 1024) {
  return { name, path: itemPath, mode, maxBytes };
}

test('collect and render deliver all five requested items through the real wake path', (t) => {
  const root = fixture(t);
  const names = ['identity', 'preferences', 'thoughts', 'work', 'handoff'];
  const items = names.map((name) => {
    const file = path.join(root, `${name}.md`);
    fs.writeFileSync(file, `${name} body`);
    return item(name, file);
  });

  const output = render(collect(items));
  assert.match(output, /^Expected 5 items: identity, preferences, thoughts, work, handoff$/m);
  for (const name of names) assert.match(output, new RegExp(`${name} body`));
  assert.match(output, /Delivered 5\/5 items\. Missing: none\. Unreadable: none\. Truncated: none\.$/);
});

test('a missing item is named in both its section and the delivery summary', (t) => {
  const root = fixture(t);
  const results = collect([item('missing-item', path.join(root, 'absent.md'))]);
  assert.equal(results[0].status, 'missing');
  const output = render(results);
  assert.match(output, /\[MISSING: Path does not exist:/);
  assert.match(output, /Delivered 0\/1 items\. Missing: missing-item\./);
});

test('a directory passed as a single file is reported unreadable with the operating-system reason', (t) => {
  const root = fixture(t);
  const results = collect([item('wrong-kind', root)]);
  assert.equal(results[0].status, 'error');
  assert.ok(results[0].reason.length > 0);
  assert.match(render(results), /Unreadable: wrong-kind \(.+\)\./);
});

test('an over-limit item reports byte counts and ends its body with a visible truncation marker', (t) => {
  const root = fixture(t);
  const file = path.join(root, 'long.md');
  fs.writeFileSync(file, 'abcdefghij');
  const results = collect([item('long-item', file, 'file', 4)]);
  assert.deepEqual(
    { status: results[0].status, text: results[0].text, originalBytes: results[0].originalBytes, includedBytes: results[0].includedBytes },
    { status: 'truncated', text: 'abcd', originalBytes: 10, includedBytes: 4 },
  );
  assert.match(render(results), /abcd\n\[TRUNCATED: original 10 bytes; included 4 bytes\]\n\nDelivered/);
});

test('latest mode chooses modification time even when date-like filenames say the opposite', (t) => {
  const root = fixture(t);
  const directory = path.join(root, 'entries');
  fs.mkdirSync(directory);
  const files = [
    ['2099-12-31.md', 'oldest', new Date('2020-01-01T00:00:00Z')],
    ['2000-01-01.md', 'newest', new Date('2022-01-01T00:00:00Z')],
    ['2050-06-15.md', 'middle', new Date('2021-01-01T00:00:00Z')],
  ];
  for (const [name, body, modified] of files) {
    const file = path.join(directory, name);
    fs.writeFileSync(file, body);
    fs.utimesSync(file, modified, modified);
  }

  const [result] = collect([item('latest', directory, 'latest')]);
  assert.equal(result.status, 'ok');
  assert.equal(path.basename(result.path), '2000-01-01.md');
  assert.equal(result.text, 'newest');
});

test('command mode reports success, timeout, nonzero exit, and empty stdout independently', () => {
  const commandItem = (name, source, timeoutMs = 1000) => ({
    name,
    mode: 'command',
    command: [process.execPath, '-e', source],
    timeoutMs,
    maxBytes: 1024,
  });
  const results = collect([
    commandItem('success', "process.stdout.write('COMMAND-COPPER')"),
    commandItem('timeout', 'setInterval(() => {}, 1000)', 20),
    commandItem('nonzero', 'process.exit(7)'),
    commandItem('empty', ''),
  ]);

  assert.deepEqual(
    results.map(({ name, status, text, reason }) => ({ name, status, text, reason })),
    [
      { name: 'success', status: 'ok', text: 'COMMAND-COPPER', reason: undefined },
      { name: 'timeout', status: 'error', text: undefined, reason: 'Command timed out after 20 ms' },
      { name: 'nonzero', status: 'error', text: undefined, reason: 'Command exited with code 7' },
      { name: 'empty', status: 'error', text: undefined, reason: 'Command produced no stdout' },
    ],
  );
  const output = render(results);
  assert.match(output, /## success\nCOMMAND-COPPER/);
  assert.match(output, /## timeout\n\[UNREADABLE: Command timed out after 20 ms\]/);
  assert.match(output, /Delivered 1\/4 items\./);
});

test('invalid command stdout stays inside its item and later items still run', (t) => {
  const trailing = path.join(fixture(t), 'trailing-ran');
  const commandItem = (name, source) => ({
    name,
    mode: 'command',
    command: [process.execPath, '-e', source],
    timeoutMs: 1000,
    maxBytes: 1024,
  });
  const results = collect([
    commandItem('before', "process.stdout.write('GOOD')"),
    commandItem('bad-utf8', 'process.stdout.write(Buffer.from([0xff]))'),
    commandItem('after', `require('node:fs').writeFileSync(${JSON.stringify(trailing)}, 'ran'); process.stdout.write('AFTER')`),
  ]);

  assert.deepEqual(results.map(({ name, status, text }) => ({ name, status, text })), [
    { name: 'before', status: 'ok', text: 'GOOD' },
    { name: 'bad-utf8', status: 'error', text: undefined },
    { name: 'after', status: 'ok', text: 'AFTER' },
  ]);
  assert.match(results[1].reason, /encoded data was not valid/i);
  assert.equal(fs.readFileSync(trailing, 'utf8'), 'ran');
  const output = render(results);
  assert.match(output, /## before\nGOOD/);
  assert.match(output, /## bad-utf8\n\[UNREADABLE: .*encoded data was not valid.*\]/i);
  assert.match(output, /## after\nAFTER/);
  assert.match(output, /Delivered 2\/3 items\./);
});

test('wake context precedes its first user on every provider projection without changing stored order', () => {
  const stored = [
    { role: 'user', content: 'first' },
    { role: 'custom', customType: 'wake-context', content: 'memory' },
    { role: 'assistant', content: 'reply' },
    { role: 'user', content: 'second' },
  ];

  for (let request = 0; request < 2; request += 1) {
    assert.deepEqual(orderWakeContext(stored).map(message => message.content), [
      'memory', 'first', 'reply', 'second',
    ]);
  }
  assert.deepEqual(stored.map(message => message.content), ['first', 'memory', 'reply', 'second']);
});

test('wake ordering leaves missing or non-adjacent pairs and other custom messages untouched', () => {
  const missing = [{ role: 'custom', customType: 'compaction', content: 'summary' }];
  const separated = [
    { role: 'user', content: 'first' },
    { role: 'custom', customType: 'other-extension', content: 'other' },
    { role: 'custom', customType: 'wake-context', content: 'memory' },
  ];
  assert.equal(orderWakeContext(missing), missing);
  assert.equal(orderWakeContext(separated), separated);
});

test('an empty wake manifest throws instead of rendering empty context', () => {
  assert.throws(() => collect([]), /requires at least one item/);
});

test('marking a session is read back from the state directory on its second check', (t) => {
  const stateDirectory = path.join(fixture(t), 'state');
  const first = once('session-a', stateDirectory);
  assert.equal(first.injected, false);
  first.mark();
  assert.equal(once('session-a', stateDirectory).injected, true);
});

test('a new session id remains uninjected after another session was marked', (t) => {
  const stateDirectory = path.join(fixture(t), 'state');
  once('session-a', stateDirectory).mark();
  assert.equal(once('session-b', stateDirectory).injected, false);
});

test('an unwritable state directory throws the filesystem reason', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wake-'));
  const stateDirectory = path.join(root, 'read-only');
  fs.mkdirSync(stateDirectory);
  perms.restrict(stateDirectory, 0o500);
  t.after(() => {
    perms.allow(stateDirectory, 0o700);
    fs.rmSync(root, { recursive: true, force: true });
  });
  assert.throws(() => once('session-a', stateDirectory).mark(), perms.deniedText(
    /Unable to record wake state.*permission denied/i,
    /Unable to record wake state.*EPERM: operation not permitted/i,
  ));
});
