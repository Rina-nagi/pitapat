const test = require('node:test');
const assert = require('node:assert/strict');
const WindowsProcessReader = require('../kit/core/background/WindowsProcessReader');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const readline = require('node:readline');
const runWindowsSteps = require('../kit/core/background/runWindowsSteps');
const readWindowsProcesses = require('../kit/core/background/readWindowsProcesses');

const script = `const readline = require('node:readline');
readline.createInterface({input: process.stdin}).on('line', line => {
  if (line === 'die') process.exit(3);
  if (line === 'hang') return;
  if (line === 'invalid') return process.stdout.write('not-json\\n');
  process.stdout.write(JSON.stringify({pid: process.pid, line}) + '\\n');
});`;

function step(input, timeout = 3000) {
  return { executable: process.execPath, args: ['-e', script], options: {
    input: `${input}\n`, windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024,
  } };
}

test('resident process serializes reads and restarts after failure', async t => {
  const reader = new WindowsProcessReader();
  t.after(() => reader.fail(new Error('test cleanup')));
  const first = await reader.read(step('first'));
  assert.equal(first.result.status, 0);
  const firstValue = JSON.parse(first.result.stdout);
  const queued = reader.read(step('second'));
  first.finish(true);
  const second = await queued;
  assert.deepEqual(JSON.parse(second.result.stdout), { pid: firstValue.pid, line: 'second' });
  second.finish(true);
  const failed = await reader.read(step('die'));
  assert.ok(failed.result.error);
  failed.finish(false);
  const restarted = await reader.read(step('third'));
  assert.notEqual(JSON.parse(restarted.result.stdout).pid, firstValue.pid);
  restarted.finish(true);
  const timedOut = await reader.read(step('hang', 200));
  assert.match(timedOut.result.error.message, /timed out/);
  timedOut.finish(false);
  const recovered = await reader.read(step('fourth'));
  assert.equal(JSON.parse(recovered.result.stdout).line, 'fourth');
  const recoveredPid = JSON.parse(recovered.result.stdout).pid;
  recovered.finish(true);
  const invalid = await reader.read(step('invalid'));
  assert.throws(() => JSON.parse(invalid.result.stdout));
  invalid.finish(false);
  const afterInvalid = await reader.read(step('after-invalid'));
  assert.notEqual(JSON.parse(afterInvalid.result.stdout).pid, recoveredPid);
  afterInvalid.finish(true);
  const blocked = reader.read(step('hang', 700));
  const expired = await reader.read(step('queued', 150));
  assert.match(expired.result.error.message, /timed out/);
  expired.finish(false);
  const blockedResult = await blocked;
  assert.match(blockedResult.result.error.message, /timed out/);
  blockedResult.finish(false);
  const final = await reader.read(step('final'));
  assert.equal(JSON.parse(final.result.stdout).line, 'final');
  final.finish(true);
});

for (const mode of ['exit', 'kill']) {
  test(`Windows resident reader leaves no process when its owner ${mode}s`, { skip: process.platform !== 'win32', timeout: 25000 }, async t => {
    const ownerScript = `const run = require('./kit/core/background/runWindowsStepsAsync');
const read = require('./kit/core/background/readWindowsProcesses');
run(read([])).then(rows => {
  const child = rows.find(row => row.ppid === process.pid);
  if (!child) throw new Error('reader child not in process table');
  console.log(JSON.stringify(child));
  if (process.argv[1] === 'kill') setInterval(() => {}, 1000);
}).catch(error => { console.error(error); process.exitCode = 1; });`;
    const owner = spawn(process.execPath, ['-e', ownerScript, mode], { cwd: require('node:path').join(__dirname, '..'), windowsHide: true });
    t.after(() => owner.kill());
    let stderr = '';
    owner.stderr.on('data', chunk => { stderr += chunk; });
    const lines = readline.createInterface({ input: owner.stdout });
    const closed = once(owner, 'close');
    const [line] = await once(lines, 'line');
    const reader = JSON.parse(line);
    if (mode === 'kill') owner.kill();
    const [code] = await closed;
    if (mode === 'exit') assert.equal(code, 0, stderr);
    const deadline = Date.now() + 10000;
    let found;
    do {
      found = runWindowsSteps(readWindowsProcesses([])).some(row => row.pid === reader.pid && row.birthTicks === reader.birthTicks);
      if (found) await new Promise(resolve => setTimeout(resolve, 100));
    } while (found && Date.now() < deadline);
    assert.equal(found, false, 'resident PowerShell outlived its owner');
  });
}
