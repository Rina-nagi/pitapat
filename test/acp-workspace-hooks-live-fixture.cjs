'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent, validateAgents } = require('../src/config');
const { shellQuote } = require('./shell-quote');
const stopProcessGroup = require('../kit/core/background/process-group');
const acpHomeEnv = require('./fixtures/acp-home-env.cjs');
const { createWindowsCommand, createWindowsProcessTracker, normalCommandTimeoutMs } = require('./windows-fake-command');
const access = { MOUSECREW_CONFIG: 'fixture-config', mousecrew_token: 'fixture-token',
  MOUSECREW_URL: 'fixture-url', PI_MCP_CONFIG_MODE: 'fixture-mode', Mousecrew_Recall_Home: 'fixture-home',
  ELECTRON_RUN_AS_NODE: '1' };

async function until(read, label, ms = 10000) {
  const deadline = Date.now() + ms;
  do {
    const value = read();
    if (value) return value;
    await delay(10);
  } while (Date.now() < deadline);
  assert.fail(`waiting for ${label}`);
}

function gone(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { if (error.code === 'ESRCH') return true; throw error; }
}

function rows(file) {
  try { return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); }
  catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

async function fixture(t, events, settings = {}, prepare) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kiro live O'Reilly 工作区-"));
  const home = path.join(root, 'home'), work = path.join(root, 'work');
  fs.mkdirSync(home); fs.mkdirSync(work); fs.mkdirSync(path.join(work, '.agents'));
  const wire = path.join(root, 'wire.jsonl'), input = path.join(root, 'input.jsonl');
  const control = path.join(root, 'control.json'), script = path.join(work, 'hook.js');
  const descendantFile = path.join(root, 'descendant.json');
  const slowStarted = path.join(root, 'slow-started'), slowEnded = path.join(root, 'slow-ended');
  const descendant = `process.on('SIGTERM',()=>{});const pgid=process.platform==='win32'?null:Number(require('node:child_process').execFileSync('ps',['-o','pgid=','-p',String(process.pid)],{encoding:'utf8'}).trim());require('node:fs').writeFileSync(${JSON.stringify(descendantFile)},JSON.stringify({pid:process.pid,parent:process.ppid,pgid}));setInterval(()=>{},1000);`;
  fs.writeFileSync(control, JSON.stringify(settings));
  fs.writeFileSync(script, `const fs=require('node:fs');const event=JSON.parse(fs.readFileSync(0,'utf8'));
const keys=${JSON.stringify([...Object.keys(access), 'ORDINARY', 'PATH', 'CLAUDE_PROJECT_DIR'])};
fs.appendFileSync(${JSON.stringify(input)},JSON.stringify({at:Date.now(),event,env:Object.fromEntries(keys.map(key=>[key,process.env[key]??null]))})+'\\n');
const block=reason=>process.stdout.write(JSON.stringify({decision:'block',reason}));
if(event.hook_event_name==='SessionStart'){
  if(JSON.parse(fs.readFileSync(${JSON.stringify(control)},'utf8')).waitSessionStart){require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:'ignore'});setInterval(()=>{},1000);}
  else process.stdout.write('startup-context');
}
if(event.hook_event_name==='UserPromptSubmit'){
  if(event.prompt==='bad')process.exit(1);
  if(event.prompt==='block')block('fixture input refusal');
  if(event.prompt==='context')process.stdout.write('prompt-context');
  if(event.prompt==='wait'&&!JSON.parse(fs.readFileSync(${JSON.stringify(control)},'utf8')).releaseInput){require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:'ignore'});setInterval(()=>{},1000);}
}
if(event.hook_event_name==='PreToolUse'){
  if(event.tool_input.command==='bad')process.exit(1);
  if(event.tool_input.command==='wait'){require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:'ignore'});setInterval(()=>{},1000);}
  if(event.tool_input.command==='blocked-shell')block('fixture tool refusal');
  if(event.tool_input.command==='slow'){fs.writeFileSync(${JSON.stringify(slowStarted)},'ready');setTimeout(()=>fs.writeFileSync(${JSON.stringify(slowEnded)},'done'),3000);}
}
if(event.hook_event_name==='PostToolUse')process.stdout.write('ignored-post-context');
if(event.hook_event_name==='Stop')block('fixture continue');
`);
  const command = process.platform === 'win32'
    ? createWindowsCommand(root, 'kiro-cli', `require(${JSON.stringify(path.join(__dirname, 'fixtures/fake-acp-agent.js'))});`)
    : path.join(root, 'kiro-cli');
  if (process.platform !== 'win32') {
    fs.copyFileSync(path.join(__dirname, 'fixtures/fake-acp-agent.js'), command); fs.chmodSync(command, 0o700);
  }
  const cleanup = createWindowsProcessTracker(t, command);
  const hookCommand = `${shellQuote(process.execPath.replaceAll('\\', '/'))} ${shellQuote(script.replaceAll('\\', '/'))}`;
  fs.writeFileSync(path.join(work, '.agents', 'hooks.json'), JSON.stringify({ hooks: Object.fromEntries(
    events.map(event => [event, [{ matcher: '*', hooks: [{ type: 'command', command: hookCommand }] }]]),
  ) }));
  prepare?.(work);
  const workspace = { id: 'workspace', displayName: 'live fixture', workDir: work, env: { ORDINARY: 'workspace-value' } };
  const agent = { id: 'window', runner: 'acp', transport: 'local', workspace: workspace.id,
    localMcp: false, kimiCu: false, idleShutdown: false,
    acp: { provider: 'kiro', command, env: { ...access, ...acpHomeEnv(home), ACP_FIXTURE_LOG: wire, ACP_FIXTURE_CONTROL: control } },
    turnIdleMs: 30000, turnHardMs: 60000 };
  assert.deepEqual(validateAgents([agent], [workspace]).errors, []);
  const cfg = normalizeAgent(agent, [workspace]);
  assert.deepEqual(cfg.env, workspace.env);
  for (const [key, value] of Object.entries(access)) assert.equal(cfg.acp.env[key], value);
  const children = [];
  const manager = new AgentManager([cfg], { dataDir: path.join(root, 'data'),
    acpQuotas: { kiro: { get: async () => null } }, spawn: (...args) => {
      const child = spawn(...args); children.push(child); return cleanup.track(child, 'workspace hooks');
    } });
  const runtime = manager.runtime(cfg.id), flows = [];
  runtime.on('flow', value => flows.push(value));
  t.after(async () => {
    const pending = runtime.runner.workspaceHooks?.hookRun?.promise;
    const closed = children.filter(child => child.exitCode === null && child.signalCode === null).map(child => once(child, 'close'));
    await cleanup.wait(async () => { await manager.destroyAll(); await Promise.all(closed); await pending; });
    const residual = rows(descendantFile)?.[0];
    if (residual?.pgid && (!gone(residual.pid) || !gone(residual.parent))) await stopProcessGroup(residual.pgid, 0);
    fs.rmSync(root, { recursive: true, force: true });
  });
  runtime.start();
  await until(() => runtime.runner.currentSessionId, 'ACP session ready');
  const send = (text, options) => { const result = runtime.send(text, options); result.catch(() => {}); return result; };
  return { root, work, runtime, manager, flows, slowStarted, slowEnded, descendantFile,
    send, wire: () => rows(wire) || [], inputs: () => rows(input) || [],
    configure: value => fs.writeFileSync(control, JSON.stringify(value)),
    journal: () => rows(runtime.runner.workspaceHooks.prepared.journalPath) || [],
    contextFile: () => runtime.runner.workspaceHooks.paths.context,
    cancellationFile: () => runtime.runner.workspaceHooks.paths.cancellation };
}

module.exports = { fixture, until, gone, rows, access };
