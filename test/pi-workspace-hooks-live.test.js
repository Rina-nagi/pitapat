const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { AgentManager } = require('../src/lib/agent-manager');
const { LogBook } = require('../src/lib/logbook');
const { normalizeAgent } = require('../src/config');
const { temporaryRoot, cleanEnv } = require('./server-cli-fixture.cjs');

const PI_CLI = path.resolve(__dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
const ACCESS_NAMES = ['MOUSECREW_CONFIG', 'MOUSECREW_TOKEN', 'MOUSECREW_URL', 'PI_MCP_CONFIG_MODE',
  'MOUSECREW_RECALL_HOME', 'mousecrew_token', 'Mousecrew_Recall_Home'];
const HOOK_SCRIPT = `const fs = require('node:fs');
let input = '';
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
  const event = JSON.parse(input);
  fs.appendFileSync('hook-events.jsonl', JSON.stringify(event) + '\\n');
  const block = reason => process.stdout.write(JSON.stringify({ decision: 'block', reason }));
  if (event.hook_event_name === 'SessionStart') return process.stdout.write('hook-startup-context');
  if (event.hook_event_name === 'UserPromptSubmit' && event.prompt === 'CASE-BLOCK-SLOW') {
    const timer = setInterval(() => {
      if (!fs.existsSync('release-input')) return;
      clearInterval(timer);
      block('delayed-rejection');
    }, 15);
    return;
  }
  if (event.hook_event_name === 'UserPromptSubmit' && event.prompt.includes('CASE-BLOCK')) return block('hook-input-refusal');
  if (event.hook_event_name === 'UserPromptSubmit' && event.prompt.includes('Background tasks finished:')) return block('hook-background-refusal');
  if (event.hook_event_name === 'Stop' && event.last_assistant_message.includes('stop-count')) return block('hook-stop-refusal');
  if (event.hook_event_name !== 'PreToolUse') return;
  const names = ${JSON.stringify(ACCESS_NAMES)};
  fs.writeFileSync('script-environment.json', JSON.stringify({
    access: names.filter(key => process.env[key] !== undefined), path: process.env.PATH,
    project: process.env.CLAUDE_PROJECT_DIR, ordinary: process.env.HOOK_ORDINARY,
  }));
  if (event.tool_input.command === 'printf forbidden-tool') return block('hook-bash-refusal');
  if (event.tool_input.command === 'printf slow-tool') {
    fs.writeFileSync('hook-sleeping', 'yes');
    setTimeout(() => { fs.writeFileSync('hook-finished', 'yes'); }, 3000);
  }
});
`;

function text(message) {
  if (typeof message?.content === 'string') return message.content;
  return (message?.content || []).filter(block => block.type === 'text').map(block => block.text).join('\n');
}

function response(res, id, content, tool) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const emit = (delta, finish_reason) => res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk',
    model: 'hook-model', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  emit({ role: 'assistant', content }, null);
  if (tool) emit({ tool_calls: [{ index: 0, id: `${id}-tool`, type: 'function',
    function: tool }] }, null);
  emit({}, tool ? 'tool_calls' : 'stop');
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model: 'hook-model', choices: [],
    usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}

async function waitFor(read, label, milliseconds = 12000) {
  const deadline = Date.now() + milliseconds;
  let result;
  do {
    result = await read();
    if (result) return result;
    if (Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  } while (true);
  throw new Error(`timed out waiting for ${label}`);
}

function rows(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
}

async function fixture(t) {
  const { root, home } = temporaryRoot(t);
  const agentDir = path.join(root, 'agent');
  const workDir = path.join(root, 'work');
  const peerDir = path.join(root, 'peer');
  for (const directory of [agentDir, workDir, peerDir]) fs.mkdirSync(directory);
  fs.mkdirSync(path.join(workDir, '.agents'));
  fs.writeFileSync(path.join(workDir, '.agents', 'hooks.json'), JSON.stringify({ hooks: Object.fromEntries(
    ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'].map(event => [event, [{ hooks: [
      { type: 'command', command: 'node hook.cjs', onFailure: 'block' },
    ] }]]),
  ) }));
  fs.writeFileSync(path.join(workDir, 'hook.cjs'), HOOK_SCRIPT);
  const parentProbe = path.join(workDir, 'parent-probe.cjs');
  fs.writeFileSync(parentProbe, `const fs = require('node:fs');
module.exports = pi => pi.on('session_start', () => {
  const names = ${JSON.stringify(ACCESS_NAMES)};
  fs.writeFileSync('pi-environment.json', JSON.stringify(names.map(key => process.env[key] !== undefined)));
});
`);
  const requests = [], held = [];
  let hold = false;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => raw += chunk);
    req.on('end', () => {
      const body = JSON.parse(raw);
      const scenario = [...body.messages].reverse().map(text).find(value => value.startsWith('CASE-')) || '';
      const record = { body, scenario };
      requests.push(record);
      const id = `hook-${requests.length}`;
      if (scenario === 'CASE-HOLD' && hold) { held.push(() => response(res, id, 'held-done')); return; }
      const hasTool = body.messages.at(-1)?.role === 'tool';
      if (scenario === 'CASE-TOOL' && !hasTool) return response(res, id, '',
        { name: 'bash', arguments: JSON.stringify({ command: 'printf forbidden-tool' }) });
      if (scenario === 'CASE-SLOW' && !hasTool) return response(res, id, '',
        { name: 'bash', arguments: JSON.stringify({ command: 'printf slow-tool' }) });
      if (scenario === 'CASE-BACKGROUND-HOOK' && requests.length === 1) return response(res, id, '【壳子报的，不是她自己说的】fixture source', {
        name: 'background_run', arguments: JSON.stringify({
          command: 'while [ ! -f release-background ]; do sleep 0.1; done; printf background-done', waitSeconds: 0,
        }),
      });
      if (scenario === 'CASE-REMINDER-SEED' && requests.length === 1) {
        return response(res, id, '【壳子报的，不是她自己说的】fixture source');
      }
      response(res, id, scenario === 'CASE-STOP' ? `stop-count-${requests.length}` : 'model-done');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers: {
    fixture: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions',
      apiKey: 'fake-key', models: [{ id: 'hook-model', contextWindow: 200000, maxTokens: 20000 }] },
  } }));
  const env = cleanEnv(home, { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PI_TELEMETRY: '0', PI_SKIP_VERSION_CHECK: '1',
    HOOK_ORDINARY: 'ordinary-kept', ...Object.fromEntries(ACCESS_NAMES.map(key => [key, 'fake-window-value'])) });
  const configs = [[workDir, 'main'], [peerDir, 'peer']].map(([directory, id]) => normalizeAgent({
    id, runner: 'pi', transport: 'local', workDir: directory, permissions: 'never', localMcp: false, kimiCu: false,
    autoWash: { enabled: false }, turnHardMs: 60000,
    pi: { provider: 'fixture', model: 'hook-model', sessionDir: path.join(root, `${id}-sessions`),
      command: [process.execPath, PI_CLI], extensions: id === 'main' ? [parentProbe] : [], args: ['--no-skills'], env },
  }));
  const spawned = [];
  const logbook = new LogBook(path.join(root, 'logs'));
  const manager = new AgentManager(configs, { dataDir: path.join(root, 'data'), logbook, spawn(command, args, options) {
    const child = spawn(command, args, options);
    spawned.push({ child, closed: new Promise(resolve => child.once('close', resolve)) });
    return child;
  } });
  const runtime = manager.runtime('main');
  const peer = manager.runtime('peer');
  t.after(async () => {
    try {
      fs.writeFileSync(path.join(workDir, 'release-input'), 'yes');
      for (const release of held.splice(0)) release();
      await manager.destroyAll();
      for (const { child, closed } of spawned) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'real Pi exit', 10000);
        await closed;
      }
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      logbook.close();
    }
  });
  return { workDir, runtime, peer, requests, logbook,
    events: () => rows(path.join(workDir, 'hook-events.jsonl')),
    journal: () => rows(path.join(workDir, '.mousecrew/hooks/main.log.jsonl')),
    hold() { hold = true; }, release() { hold = false; for (const release of held.splice(0)) release(); },
  };
}

async function stage(t, name, exercise) {
  let passed = false;
  await t.test(name, async () => { await exercise(); passed = true; });
  assert.equal(passed, true, `${name} failed; later stages not attempted`);
}

test('real Pi retains shell receipt and fabricated-opener reminder after a hook blocks input', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const options = { source: 'dm', caller: 'dm' };
  assert.equal((await f.runtime.send('CASE-REMINDER-SEED', options)).text, '【壳子报的，不是她自己说的】fixture source');
  const shellDone = new Promise(resolve => f.runtime.once('shell:done', resolve));
  f.runtime.startShell('printf shell-receipt-reminder');
  await shellDone;
  const count = f.requests.length;
  await assert.rejects(f.runtime.send('CASE-BLOCK-REMINDER', options), /工作区 Hook 拦下了这条消息/);
  assert.equal(f.requests.length, count);
  await f.runtime.send('CASE-REMINDER-NEXT', options);
  const delivered = text(f.requests.at(-1).body.messages.filter(message => message.role === 'user').at(-1));
  assert.ok(delivered.includes('【App 的提醒，不是她说的话】'), 'a blocked input must retain the fabricated-opener reminder');
  assert.ok(delivered.includes('shell-receipt-reminder'), 'a blocked input must retain the shell receipt');
  await f.runtime.send('CASE-AFTER-REMINDER', options);
  const following = text(f.requests.at(-1).body.messages.filter(message => message.role === 'user').at(-1));
  assert.equal(following.includes('【App 的提醒，不是她说的话】'), false);
  assert.equal(following.includes('shell-receipt-reminder'), false);
});

test('real Pi settles a hook-blocked background completion once and retains both reminders', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const options = { source: 'dm', caller: 'dm' };
  const received = marker => f.requests.filter(row => row.body.messages.some(message =>
    message.role === 'user' && text(message).includes(marker)));
  const backgroundInputs = () => f.events().filter(event => event.hook_event_name === 'UserPromptSubmit'
    && event.prompt.includes('Background tasks finished:'));
  await f.runtime.send('CASE-BACKGROUND-HOOK', options);
  assert.ok(received('CASE-BACKGROUND-HOOK').length > 0, 'the actual HTTP user-content reader sees its known delivered input');
  const shellDone = new Promise(resolve => f.runtime.once('shell:done', resolve));
  f.runtime.startShell('printf shell-receipt-reminder');
  const completed = await shellDone;
  assert.equal(completed.output, 'shell-receipt-reminder');
  assert.equal(completed.exitCode, 0);
  fs.writeFileSync(path.join(f.workDir, 'release-background'), 'yes');
  await waitFor(() => backgroundInputs().length > 0, 'real background completion input');
  const blockedPrompt = backgroundInputs()[0].prompt;
  assert.ok(blockedPrompt.includes('【App 的提醒，不是她说的话】'), 'the rejected completion actually carried the pending fabricated-opener reminder');
  await f.runtime.send('CASE-REMINDER-NEXT', options);
  const delivered = text(f.requests.at(-1).body.messages.filter(message => message.role === 'user').at(-1));
  assert.ok(delivered.includes('【App 的提醒，不是她说的话】'), 'the handled completion retains the fabricated-opener reminder');
  assert.ok(delivered.includes('shell-receipt-reminder'), 'the handled completion retains the shell receipt');
  await f.runtime.send('CASE-AFTER-REMINDER', options);
  const following = text(f.requests.at(-1).body.messages.filter(message => message.role === 'user').at(-1));
  assert.equal(following.includes('【App 的提醒，不是她说的话】'), false);
  assert.equal(following.includes('shell-receipt-reminder'), false);
  assert.equal(backgroundInputs().length, 1, 'the Hook-handled completion is not requeued between later real user turns');
  assert.equal(received('Background tasks finished:').length, 0, 'the proven HTTP reader never sees the rejected completion');
});

test('real Pi marks fast allowed interjection delivered before a slow hook rejects the earlier input', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  f.hold();
  const turn = f.runtime.send('CASE-HOLD', { source: 'dm', caller: 'dm' });
  void turn.catch(() => {});
  await waitFor(() => f.requests.some(row => row.scenario === 'CASE-HOLD'), 'held opener');
  const statuses = [];
  const first = f.runtime.interject('CASE-BLOCK-SLOW', { source: 'dm', caller: 'dm',
    onInterjectionStatus: status => statuses.push(['first', status]) });
  assert.ok(first);
  await waitFor(() => f.events().some(event => event.prompt === 'CASE-BLOCK-SLOW'), 'slow input hook');
  const second = f.runtime.interject('CASE-ALLOW-FAST', { source: 'dm', caller: 'dm',
    onInterjectionStatus: status => statuses.push(['second', status]) });
  assert.ok(second);
  await waitFor(() => f.runtime.runner.pendingInterjections.some(entry => entry.text === 'CASE-ALLOW-FAST'), 'second input is tracked');
  f.release();
  await waitFor(() => f.requests.some(row => row.scenario === 'CASE-ALLOW-FAST'), 'fast input reaches the model');
  await waitFor(() => statuses.some(([label, status]) => label === 'second' && status === 'delivered'), 'delivery notification for the already received input', 5000);
  assert.deepEqual(statuses, [['second', 'delivered']], 'the real model has received B while A is still undecided');
  fs.writeFileSync(path.join(f.workDir, 'release-input'), 'yes');
  assert.equal((await first).delivered, false);
  assert.equal((await second).delivered, true);
  assert.deepEqual(statuses, [['second', 'delivered'], ['first', 'undelivered']]);
  assert.deepEqual(f.runtime.runner.pendingInterjections, []);
  await turn;
});

test('backend stop awaits workspace hook cleanup including a SIGTERM-ignoring grandchild without journaling cancellation', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const grandchild = "const fs=require('node:fs');process.on('SIGTERM',()=>{});fs.writeFileSync('shutdown-ready.tmp',JSON.stringify({pid:process.pid,hookPid:Number(process.argv[1])}));fs.renameSync('shutdown-ready.tmp','shutdown-ready.json');setInterval(()=>{},1000);";
  fs.writeFileSync(path.join(f.workDir, 'hook.cjs'), `const {spawn}=require('node:child_process');
let input='';
process.stdin.on('data',chunk=>input+=chunk);
process.stdin.on('end',()=>{
  const event=JSON.parse(input);
  if(event.hook_event_name!=='UserPromptSubmit')return;
  if(event.prompt==='CASE-SHUTDOWN-CONTROL')process.exit(7);
  spawn(process.execPath,['-e',${JSON.stringify(grandchild)},String(process.pid)],{stdio:'ignore'});
});
`);
  const alive = pid => {
    if (process.platform === 'linux') {
      try { if (fs.readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z ')) return false; }
      catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    }
    try { process.kill(pid, 0); return true; }
    catch (error) { if (error.code === 'ESRCH') return false; throw error; }
  };
  let pids = [];
  t.after(() => {
    for (const pid of pids) if (alive(pid)) process.kill(pid, 'SIGKILL');
  });
  await assert.rejects(f.runtime.send('CASE-SHUTDOWN-CONTROL', { source: 'dm' }), /工作区 Hook 拦下了这条消息/);
  const before = f.journal();
  assert.equal(before.length, 1, 'uncancelled real failure proves this journal reader sees a record');
  const turn = f.runtime.send('CASE-SHUTDOWN', { source: 'dm' }).catch(() => {});
  const marker = path.join(f.workDir, 'shutdown-ready.json');
  const identity = await waitFor(() => fs.existsSync(marker) && JSON.parse(fs.readFileSync(marker, 'utf8')), 'registered real grandchild');
  pids = [identity.pid, identity.hookPid];
  assert.ok(pids.every(pid => Number.isInteger(pid) && pid > 1 && alive(pid)));
  const proc = f.runtime.proc;
  const closed = new Promise(resolve => proc.once('close', resolve));
  f.runtime.stop();
  await closed;
  await waitFor(() => pids.every(pid => !alive(pid)), 'window-stop hook group is gone', 5000);
  assert.deepEqual(f.journal(), before, 'window cancellation adds zero rows to the proven journal');
  await turn;
});

test('real Pi and AgentManager run workspace hooks against a local model', { timeout: 80000 }, async t => {
  const f = await fixture(t);
  await stage(t, 'SessionStart context reaches the first model request and scripts lose access without changing Pi', async () => {
    assert.equal((await f.runtime.send('CASE-WARM', { source: 'dm' })).text, 'model-done');
    assert.equal(f.requests.length, 1);
    assert.match(JSON.stringify(f.requests[0].body), /hook-startup-context/);
    assert.equal(f.events().filter(event => event.hook_event_name === 'SessionStart').length, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.workDir, 'pi-environment.json'), 'utf8')), ACCESS_NAMES.map(() => true));
    assert.equal((await f.peer.send('CASE-PEER-WARM', { source: 'dm' })).text, 'model-done');
  });
  await stage(t, 'PreToolUse blocks bash and its reason appears in the next real request', async () => {
    await f.runtime.send('CASE-TOOL', { source: 'dm' });
    const requests = f.requests.filter(request => request.scenario === 'CASE-TOOL');
    assert.equal(requests.length, 2);
    assert.ok(requests[1].body.messages.some(message => message.role === 'tool' && text(message).includes('hook-bash-refusal')));
    const env = JSON.parse(fs.readFileSync(path.join(f.workDir, 'script-environment.json'), 'utf8'));
    assert.deepEqual(env.access, []);
    assert.equal(typeof env.path, 'string');
    assert.ok(env.path.length > 0);
    assert.equal(env.project, f.workDir);
    assert.equal(env.ordinary, 'ordinary-kept');
  });
  await stage(t, 'Stop always blocks yet produces exactly four requests and one stop_limit record', async () => {
    const before = f.events().length;
    await f.runtime.send('CASE-STOP', { source: 'dm' });
    assert.equal(f.requests.filter(request => request.scenario === 'CASE-STOP').length, 4);
    const stops = f.events().slice(before).filter(event => event.hook_event_name === 'Stop');
    assert.deepEqual(stops.map(event => event.stop_hook_active), [false, true, true, true]);
    assert.ok(stops.every(event => event.last_assistant_message.startsWith('stop-count-')));
    assert.equal(f.journal().filter(row => row.kind === 'stop_limit').length, 1);
    await f.runtime.send('CASE-AFTER-STOP', { source: 'dm' });
    assert.equal(f.events().filter(event => event.hook_event_name === 'Stop').at(-1).stop_hook_active, false);
  });
  await stage(t, 'a blocked idle message settles within its own five-second deadline without reaching the model', async () => {
    const count = f.requests.length;
    let timer;
    const timeout = Symbol('five-second-deadline');
    let result;
    try {
      result = await Promise.race([
        f.runtime.send('CASE-BLOCK-IDLE', { source: 'dm' }).then(value => ({ value }), error => ({ error })),
        new Promise(resolve => { timer = setTimeout(() => resolve(timeout), 5000); }),
      ]);
    } finally { clearTimeout(timer); }
    assert.notEqual(result, timeout, 'Hook-blocked input must settle within five seconds, not the outer timeout');
    assert.match(String(result.error?.message || result.value?.error || ''), /工作区 Hook 拦下了这条消息/);
    assert.equal(f.requests.length, count);
    assert.ok(f.logbook.query({ agent: 'main', q: '工作区 Hook 拦下了这条消息：hook-input-refusal' })
      .entries.some(entry => entry.kind === 'extension' && entry.level === 'warn'));
  });
  await stage(t, 'ordinary and command interjections mark blocked input undelivered and do not poison the following echo', async () => {
    f.hold();
    const turn = f.runtime.send('CASE-HOLD', { source: 'dm', caller: 'dm' });
    await waitFor(() => f.requests.some(request => request.scenario === 'CASE-HOLD'), 'held model request');
    const ordinary = f.runtime.interject('CASE-BLOCK-ORDINARY', { source: 'dm', caller: 'dm' });
    assert.ok(ordinary);
    assert.equal((await ordinary).delivered, false);
    const command = f.runtime.interject('CASE-BLOCK-COMMAND', { source: 'dm', caller: 'dm:command', command: 'fixture' });
    assert.ok(command);
    assert.equal((await command).delivered, false);
    const accepted = f.runtime.interject('CASE-ALLOW-INTERJECTION', { source: 'dm', caller: 'dm' });
    assert.ok(accepted);
    f.release();
    assert.equal((await accepted).delivered, true);
    await turn;
  });
  await stage(t, 'a three-second PreToolUse wait leaves the model server and another backend window responsive', async () => {
    let settled = false, outcome;
    const sentAt = Date.now();
    const slow = f.runtime.send('CASE-SLOW', { source: 'dm' });
    slow.then(value => {
      outcome = { settledAt: Date.now(), kind: 'done', text: value?.text, failure: value?.failure };
      settled = true;
    }, error => {
      outcome = { settledAt: Date.now(), kind: 'error', name: error?.name, message: error?.message };
      settled = true;
    });
    await waitFor(() => fs.existsSync(path.join(f.workDir, 'hook-sleeping')), 'real sleeping hook');
    assert.equal(settled, false, `CASE-SLOW sentAt=${sentAt}; outcome=${JSON.stringify(outcome)}`);
    assert.equal((await f.peer.send('CASE-PEER-DURING-HOOK', { source: 'dm' })).text, 'model-done');
    assert.ok(f.requests.some(request => request.scenario === 'CASE-PEER-DURING-HOOK'));
    assert.equal(fs.existsSync(path.join(f.workDir, 'hook-finished')), false, 'peer finishes while the hook is still sleeping');
    assert.equal(settled, false, `CASE-SLOW sentAt=${sentAt}; outcome=${JSON.stringify(outcome)}`);
    await slow;
    assert.equal(fs.existsSync(path.join(f.workDir, 'hook-finished')), true);
  });
});
