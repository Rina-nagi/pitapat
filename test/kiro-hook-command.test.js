'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { shellQuote } = require('./shell-quote');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const quotedName = "O'Reilly O‘Reilly O’Reilly O‚Reilly O‛Reilly 中文";

async function relocated(t) {
  const { root } = temporaryRoot(t);
  const repo = path.join(root, '程序 ' + quotedName), source = path.resolve(__dirname, '..');
  const files = ['kit/kiro', 'kit/core/hooks', 'kit/core/hook-dialects', 'kit/core/background',
    'kit/core/mousecrew-write', 'kit/core/private-file', 'kit/acp-providers.mjs',
    'src/lib/workspace-hooks.js', 'src/lib/atomic-file.js', 'src/lib/json-error-line.js',
    'src/lib/window-env.js', 'src/lib/runner-capabilities', 'src/lib/runners/shell-environments.js',
    'src/lib/runners/acp-kiro-workspace-hooks.js'];
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    await fs.promises.cp(path.join(source, file), path.join(repo, file), { recursive: true });
  }
  const runtime = path.join(repo, path.basename(process.execPath));
  if (process.platform === 'win32') fs.copyFileSync(process.execPath, runtime);
  else fs.symlinkSync(process.execPath, runtime);
  return { root, repo, runtime };
}

function execute(command, input, cwd, env) {
  const windows = process.platform === 'win32';
  const child = spawn(windows ? 'powershell' : '/bin/sh', [windows ? '-Command' : '-c', command], {
    cwd, env: { ...process.env, ...env }, windowsHide: true, stdio: 'pipe',
  });
  return new Promise((resolve, reject) => {
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.stdin.on('error', error => { if (!['EPIPE', 'EOF'].includes(error.code)) reject(error); });
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(input));
  });
}

test('buildHooks原命令在本机真shell保退2和三路中文，程序桥工作区路径带空格直弯单引号中文', async t => {
  const { root, repo, runtime } = await relocated(t);
  const work = path.join(root, '工作区 ' + quotedName);
  fs.mkdirSync(path.join(work, '.agents'), { recursive: true });
  const script = path.join(work, 'hook.cjs'), log = path.join(root, 'inputs.jsonl');
  fs.writeFileSync(script, `const fs=require('node:fs');const event=JSON.parse(fs.readFileSync(0,'utf8'));
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(event)+'\\n');
if(event.hook_event_name==='PreToolUse'){process.stderr.write('禁止这条中文命令');process.exitCode=2;}
else process.stdout.write('起窗中文补话');`);
  const command = `${shellQuote(runtime.replaceAll('\\', '/'))} ${shellQuote(script.replaceAll('\\', '/'))}`;
  fs.writeFileSync(path.join(work, '.agents', 'hooks.json'), JSON.stringify({ hooks: Object.fromEntries(
    ['SessionStart', 'PreToolUse', 'UserPromptSubmit'].map(event => [event, [{ hooks: [{ type: 'command', command }] }]]),
  ) }));
  const AcpWorkspaceHooks = require(path.join(repo, 'src/lib/runners/acp-kiro-workspace-hooks'));
  const hooks = new AcpWorkspaceHooks({ id: 'window', workDir: work }, null, { runtimeExecutable: runtime, onSignal() {} });
  const record = path.join(root, 'bridge.json'), preload = path.join(root, 'preload.cjs');
  fs.writeFileSync(preload, `if(require('node:path').basename(process.argv[1]||'')==='hookBridge.js')process.on('exit',()=>require('node:fs').writeFileSync(${JSON.stringify(record)},JSON.stringify({argument:process.argv[2],env:process.env.ELECTRON_RUN_AS_NODE})));`);
  const env = { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` };
  const native = { session_id: 'session', cwd: work, tool_name: 'shell',
    tool_input: { command: 'echo 中文命令', path: path.join(work, '中文路径.txt') } };
  const blocked = await execute(hooks.hooks.preToolUse[0].command, { ...native, hook_event_name: 'preToolUse' }, work, env);
  assert.equal(blocked.code, 2, blocked.stderr);
  assert.equal(blocked.stdout, ''); assert.equal(blocked.stderr, '禁止这条中文命令');
  const observed = JSON.parse(fs.readFileSync(record, 'utf8'));
  assert.match(observed.argument, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(JSON.parse(Buffer.from(observed.argument, 'base64url').toString('utf8')), hooks.options);
  assert.equal(observed.env, '1');
  const input = JSON.parse(fs.readFileSync(log, 'utf8').trim());
  assert.deepEqual(input.tool_input, native.tool_input); assert.equal(input.cwd, work);
  const started = await execute(hooks.hooks.agentSpawn[0].command, { ...native, hook_event_name: 'agentSpawn' }, work, env);
  assert.deepEqual(started, { code: 0, stdout: '起窗中文补话', stderr: '' });
  fs.writeFileSync(hooks.paths.context, '发话中文补话');
  const prompted = await execute(hooks.hooks.userPromptSubmit[0].command,
    { ...native, hook_event_name: 'userPromptSubmit', prompt: '中文提问' }, work, env);
  assert.deepEqual(prompted, { code: 0, stdout: '发话中文补话', stderr: '' });
  assert.equal(fs.existsSync(hooks.paths.context), false);
});
