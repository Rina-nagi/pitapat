const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const stopProcessGroup = require('../kit/core/background/process-group');

const run = promisify(execFile);
const HOLDER = `const child = require('node:child_process').spawn(process.execPath, ['-e', ''], { detached: true, stdio: 'ignore' });
require('node:fs').writeSync(1, child.pid + '\\n');
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);`;

async function zombieGroup(t) {
  const holder = spawn(process.execPath, ['-e', HOLDER], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => holder.kill('SIGKILL'));
  let text = '';
  for await (const chunk of holder.stdout) {
    text += chunk;
    if (text.includes('\n')) break;
  }
  const pid = Number(text.trim());
  assert.ok(Number.isInteger(pid) && pid > 1, `holder reported a group id: ${text}`);
  const deadline = Date.now() + 10000;
  for (;;) {
    const { stdout } = await run('ps', ['-o', 'stat=', '-p', String(pid)]);
    if (stdout.trim().startsWith('Z')) return pid;
    if (Date.now() >= deadline) throw new Error(`group leader ${pid} never became a zombie: ${stdout.trim()}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

test('a process group holding only an unreaped zombie is stopped without throwing', { skip: process.platform === 'win32' }, async t => {
  const pid = await zombieGroup(t);
  const logged = [];
  t.mock.method(console, 'error', line => logged.push(String(line)));
  assert.doesNotThrow(() => stopProcessGroup(pid, 20), 'terminating a group whose only member is an unreaped zombie');
  if (process.platform !== 'darwin') return;
  const deadline = Date.now() + 3000;
  while (!logged.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.match(logged.join('\n'), new RegExp(`^background process group ${pid} kill failed: .*EPERM`), 'the forced kill still says the group could not be signalled');
});

test('a short-lived caller awaits stop before exiting and leaves no SIGTERM-ignoring descendant', { skip: process.platform === 'win32' }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'short-lived-group-'));
  const marker = path.join(directory, 'descendant.json'), groupFile = path.join(directory, 'group.json');
  t.after(() => {
    if (fs.existsSync(groupFile)) {
      const pid = JSON.parse(fs.readFileSync(groupFile, 'utf8')).pid;
      try { process.kill(-pid, 'SIGKILL'); } catch (error) {
        if (!['ESRCH', 'EPERM'].includes(error.code)) throw error;
      }
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const descendant = `process.on('SIGTERM',()=>{});
require('node:fs').writeFileSync(${JSON.stringify(marker)},JSON.stringify({pid:process.pid}));setInterval(()=>{},1000);`;
  const group = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:'ignore'});setInterval(()=>{},1000);`;
  const owner = `const fs=require('node:fs');
const stop=require(${JSON.stringify(require.resolve('../kit/core/background/process-group'))});
const group=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(group)}],{detached:true,stdio:'ignore'});
group.unref();fs.writeFileSync(${JSON.stringify(groupFile)},JSON.stringify({pid:group.pid}));
(async()=>{
  for(;;){try{const pid=JSON.parse(fs.readFileSync(${JSON.stringify(marker)},'utf8')).pid;process.kill(pid,0);break;}catch{await new Promise(resolve=>setTimeout(resolve,10));}}
  await stop(group.pid,100);
  process.exit(0);
})().catch(()=>process.exit(1));`;
  await run(process.execPath, ['-e', owner], { timeout: 10000 });
  const pid = JSON.parse(fs.readFileSync(marker, 'utf8')).pid;
  const deadline = Date.now() + 3000;
  for (;;) {
    try { process.kill(pid, 0); } catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    assert.ok(Date.now() < deadline, 'SIGTERM-ignoring descendant survived the short-lived caller');
    await delay(10);
  }
});
