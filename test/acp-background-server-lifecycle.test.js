'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const Fixture = require('./acp-background-fixture.cjs');
const { cleanEnv, collect, removeTempRoot } = require('./server-cli-fixture.cjs');
const BackgroundLedger = require('../kit/core/background/ledger');
const backgroundPaths = require('../kit/core/background/backgroundPaths');
const cleanup = require('../kit/core/background/cleanup');

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

async function server(r, owners) {
  const env = cleanEnv(r.home);
  for (const key of ['ProgramFiles', 'ProgramFiles(x86)']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const child = spawn(process.execPath, [path.join(__dirname, 'fixtures/acp-background-server.cjs'), r.root], {
    env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
  });
  const observed = collect(child);
  owners.push({ child, ...observed });
  const [message] = await once(child, 'message');
  assert.equal(message.kind, 'ready', observed.output().stderr);
  return {
    child, ...observed,
    async call(name, args) {
      const before = r.rows().filter(row => row.kind === 'background-result').length;
      const response = once(child, 'message');
      child.send({ id: name, operation: 'send', text: 'background:' + JSON.stringify({ name, arguments: args }) });
      const [answer] = await response;
      assert.equal(answer.id, name);
      assert.equal(answer.error, undefined, answer.error);
      assert.equal(r.rows().filter(row => row.kind === 'background-result').length, before + 1,
        JSON.stringify({ errors: r.rows().filter(row => row.kind === 'background-error'), prompt: r.prompts().at(-1) }));
      return answer;
    },
  };
}

async function serverFixture(t) {
  const r = Object.assign(new Fixture(), Fixture.prepare(t));
  const owners = [];
  const paths = backgroundPaths(r.agents[0].workDir, r.agents[0].id);
  const ledger = new BackgroundLedger(paths.ledgerPath);
  t.after(async () => {
    await r.tracker.wait(async () => {
      for (const owner of owners) {
        if (owner.child.exitCode === null && owner.child.signalCode === null) owner.child.send({ operation: 'shutdown' });
        await owner.closed;
      }
    });
    const groups = [];
    cleanup(paths.ledgerPath, undefined, group => groups.push(group));
    await Promise.all(groups);
    removeTempRoot(r.parentRoot);
  });
  fs.writeFileSync(path.join(r.root, 'server-agents.json'), JSON.stringify(r.agents));
  return { r, owners, ledger, owner: await server(r, owners) };
}

for (const ending of ['normal shutdown', 'backend crash and fresh backend']) {
  test(`App后台寿命：${ending}从生产server入口收实际父子进程和原账`, { timeout: 60000 }, async t => {
    const { r, owners, ledger, owner } = await serverFixture(t);
    const parent = path.join(r.root, 'parent.json'), descendant = path.join(r.root, 'descendant.json');
    const childSource = `process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(${JSON.stringify(descendant)},JSON.stringify({pid:process.pid}));setInterval(()=>{},1000);`;
    const command = r.command('server-owned-tree', `process.on('SIGTERM',()=>{});require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(childSource)}],{stdio:'ignore'});require('node:fs').writeFileSync(${JSON.stringify(parent)},JSON.stringify({pid:process.pid}));setInterval(()=>{},1000);`);
    await owner.call('background_run', { command, waitSeconds: 0 });
    const task = r.decode(r.rows().filter(row => row.kind === 'background-result').at(-1).result);
    await Fixture.until(() => Fixture.readPid(parent) && Fixture.readPid(descendant), 'actual native descendants started');
    const pids = [parent, descendant].map(file => Fixture.readPid(file));
    for (const pid of pids) assert.equal(alive(pid), true);
    assert.equal(ledger.read()[0].id, task.id);
    if (ending === 'normal shutdown') {
      owner.child.send({ operation: 'shutdown' });
      const result = await owner.closed;
      assert.equal(result.code, 0, result.stderr);
    } else {
      owner.child.kill('SIGKILL');
      await owner.closed;
      assert.equal(pids.some(alive), true, 'crash must actually leave an orphan to recover');
      assert.equal(ledger.read()[0].id, task.id);
      const fresh = await server(r, owners);
      await fresh.call('background_list', {});
      assert.deepEqual(r.decode(r.rows().filter(row => row.kind === 'background-result').at(-1).result), []);
    }
    for (const pid of pids) await Fixture.until(() => !alive(pid), `production backend removed descendant ${pid}`);
    assert.deepEqual(ledger.read(), []);
  });
}

test('App后台寿命：脱组持管道时生产server正常退出有界并明确失败',
  { timeout: 35000, skip: process.platform === 'win32' }, async t => {
    let escapedPid;
    t.after(() => {
      if (!escapedPid) return;
      try { process.kill(escapedPid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    });
    const { r, owner, ledger } = await serverFixture(t);
    const pidFile = path.join(r.root, 'server-escaped-pipe.json');
    await owner.call('background_run', { command: r.detachedPipe(pidFile), waitSeconds: 0 });
    escapedPid = await Fixture.until(() => Fixture.readPid(pidFile), 'server escaped holder started');
    assert.equal(alive(escapedPid), true);
    assert.equal(ledger.read().length, 1);
    owner.child.send({ operation: 'shutdown' });
    await Fixture.until(() => owner.child.exitCode !== null || owner.child.signalCode !== null,
      'production shutdown returned instead of waiting for the detached pipe');
    const result = await owner.closed;
    assert.equal(result.code, 1, result.stderr);
    assert.deepEqual(ledger.read(), []);
    assert.equal(alive(escapedPid), true, 'releasing local pipes must not claim to kill escaped processes');
  });
