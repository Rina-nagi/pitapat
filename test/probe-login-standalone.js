#!/usr/bin/env node

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { PiPackage } = require('../src/lib/PiPackage');

const ROOT = path.join(__dirname, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-login-live-'));
const home = path.join(root, 'home');
const dataDir = path.join(root, 'data');
const workspace = path.join(root, 'workspace');
const fakeBin = path.join(root, 'bin');
const token = 'login-live-probe-token-abcdefghijklmnopqrstuvwxyz';
const configDirRecord = path.join(root, 'claude-config.txt');
const stubbornMarker = path.join(root, 'stubborn');
const claudePidFile = path.join(root, 'claude-pid');
const pwned = path.join(root, 'pwned');
const secret = `!touch ${pwned}`;
const claudeOnly = process.env.MOUSECREW_CLAUDE_ACCOUNT_PROBE === '1';

for (const directory of [home, dataDir, workspace, fakeBin]) fs.mkdirSync(directory, { recursive: true });
fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
  host: '127.0.0.1', port: 0, tokenFile: path.join(dataDir, 'auth.json'),
}, null, 2));
fs.writeFileSync(path.join(dataDir, 'auth.json'), JSON.stringify({ token }), { mode: 0o600 });
fs.writeFileSync(path.join(dataDir, 'agents.json'), JSON.stringify({
  workspaces: [{ id: 'probe', displayName: 'Probe', workDir: workspace }], agents: [],
}, null, 2));
const fakeClaude = path.join(fakeBin, 'claude');
fs.writeFileSync(fakeClaude, `#!/bin/sh
if [ "$1 $2" = "auth status" ]; then
  if [ -n "\${CLAUDE_CONFIG_DIR-}" ]; then
    printf 'status:%s\\n' "$CLAUDE_CONFIG_DIR" >> "$FAKE_CLAUDE_CONFIG_RECORD"
    if [ -f "$CLAUDE_CONFIG_DIR/.fake-logged-in" ]; then
      printf '{"loggedIn":true,"email":"other@example.test","orgName":"Probe Org","subscriptionType":"max"}\\n'
    else
      printf '{"loggedIn":false}\\n'
    fi
  else
    printf 'status:<default>\\n' >> "$FAKE_CLAUDE_CONFIG_RECORD"
    printf '{"loggedIn":true,"email":"default@example.test","orgName":"Default Org","subscriptionType":"max"}\\n'
  fi
  exit 0
fi
printf 'login:%s\\n' "\${CLAUDE_CONFIG_DIR-<default>}" >> "$FAKE_CLAUDE_CONFIG_RECORD"
printf '%s\\n' "$$" > "$FAKE_CLAUDE_PID_FILE"
printf 'https://claude.example/authorize\\nPaste code here\\nCLAUDE_RAW_SECRET_MARKER\\n'
if [ -f "$FAKE_CLAUDE_STUBBORN" ]; then
  trap '' TERM
  while :; do sleep 1; done
fi
IFS= read -r code
if [ -n "\${CLAUDE_CONFIG_DIR-}" ]; then touch "$CLAUDE_CONFIG_DIR/.fake-logged-in"; fi
exit 0
`, { mode: 0o755 });

let stdout = '';
let stderr = '';
const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'mousecrew-server.js'), 'run', '--data-dir', dataDir], {
  cwd: ROOT,
  env: {
    HOME: home,
    PATH: `${fakeBin}:/opt/homebrew/bin:/usr/bin:/bin`,
    TMPDIR: process.env.TMPDIR || os.tmpdir(),
    LANG: 'en_US.UTF-8',
    FAKE_CLAUDE_CONFIG_RECORD: configDirRecord,
    FAKE_CLAUDE_STUBBORN: stubbornMarker,
    FAKE_CLAUDE_PID_FILE: claudePidFile,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', chunk => { stdout += chunk; });
child.stderr.on('data', chunk => { stderr += chunk; });
const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));

function out(label, value) {
  process.stdout.write(`${label}=${JSON.stringify(value)}\n`);
}

async function waitFor(predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    if (child.exitCode !== null) throw new Error(`backend exited early: ${child.exitCode}\n${stderr}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('probe timed out');
}

async function request(base, method, route, body) {
  const response = await fetch(base + route, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await response.json();
  return { status: response.status, body: json };
}

async function eventStream(base) {
  const controller = new AbortController();
  const response = await fetch(`${base}/api/login/events`, {
    headers: { Authorization: `Bearer ${token}` }, signal: controller.signal,
  });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events = [];
  async function until(predicate, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const known = events.find(predicate);
      if (known) return known;
      const { done, value } = await reader.read();
      if (done) throw new Error('login SSE ended');
      buffer += decoder.decode(value, { stream: true });
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = block.split('\n').find(line => line.startsWith('data: '));
        if (data) events.push(JSON.parse(data.slice(6)));
      }
    }
    throw new Error('login event timed out');
  }
  return { controller, events, until };
}

async function run() {
  const runtimeFile = path.join(dataDir, 'server.json');
  const runtime = await waitFor(() => {
    try { return JSON.parse(fs.readFileSync(runtimeFile, 'utf8')); } catch { return null; }
  });
  const base = `http://127.0.0.1:${runtime.port}`;
  out('home', home);
  out('data_dir', dataDir);

  const providers = await request(base, 'GET', '/api/login/providers');
  out('providers', providers);
  const models = await request(base, 'GET', '/api/login/models?provider=kimi-coding');
  out('models', models);

  let kimiEvents;
  let promptCancelEvents;
  let keyEvents;
  if (!claudeOnly) {
    kimiEvents = await eventStream(base);
    const kimiStart = await request(base, 'POST', '/api/login', {
      workspaceId: 'probe', displayName: 'Kimi Probe', provider: 'kimi-coding', authType: 'oauth',
    });
    out('kimi_start', kimiStart);
    const device = await kimiEvents.until(event => event.type === 'login_notification'
      && event.notification?.type === 'device_code');
    device.notification.userCode = '<redacted>';
    const kimiCancel = await request(base, 'DELETE', `/api/login/${kimiStart.body.loginId}`);
    await kimiEvents.until(event => event.type === 'login_cancelled');
    kimiEvents.controller.abort();
    out('kimi_events', kimiEvents.events);
    out('kimi_cancel', kimiCancel);

    promptCancelEvents = await eventStream(base);
    const promptCancelStart = await request(base, 'POST', '/api/login', {
      workspaceId: 'probe', displayName: 'Prompt Cancel Probe', provider: 'deepseek', authType: 'api_key',
    });
    const cancelledPrompt = await promptCancelEvents.until(event => event.type === 'login_prompt');
    const promptCancel = await request(base, 'DELETE', `/api/login/prompts/${cancelledPrompt.promptId}`);
    await promptCancelEvents.until(event => event.type === 'login_cancelled');
    promptCancelEvents.controller.abort();
    out('prompt_cancel_start', promptCancelStart);
    out('prompt_cancel', promptCancel);
    out('prompt_cancel_events', promptCancelEvents.events);

    keyEvents = await eventStream(base);
    const keyStart = await request(base, 'POST', '/api/login', {
      workspaceId: 'probe', displayName: 'Key Probe', provider: 'deepseek', authType: 'api_key',
    });
    const keyPrompt = await keyEvents.until(event => event.type === 'login_prompt');
    const keyAnswer = await request(base, 'POST', `/api/login/prompts/${keyPrompt.promptId}`, { value: secret });
    await keyEvents.until(event => event.type === 'login_completed');
    keyEvents.controller.abort();
    out('key_start', keyStart);
    out('key_answer', keyAnswer);
    out('key_events', keyEvents.events);

    const auth = JSON.parse(fs.readFileSync(path.join(home, '.pi', 'agent', 'auth.json'), 'utf8'));
    const located = new PiPackage({ env: { PATH: '/opt/homebrew/bin' } }).locate();
    const resolver = await import(pathToFileURL(path.join(
      path.dirname(located.entry), 'core', 'resolve-config-value.js',
    )).href);
    out('key_literal_roundtrip', resolver.resolveConfigValueUncached(auth.deepseek.key) === secret);
    out('pwned_exists', fs.existsSync(pwned));
    const rosterAfterKey = JSON.parse(fs.readFileSync(path.join(dataDir, 'agents.json'), 'utf8'));
    out('key_window', rosterAfterKey.agents.at(-1).pi);
  }

  const claudeEvents = await eventStream(base);
  const claudeStart = await request(base, 'POST', '/api/login', {
    workspaceId: 'probe', displayName: 'Claude Probe', provider: 'claude', authType: 'oauth',
  });
  await claudeEvents.until(event => event.type === 'login_completed');
  claudeEvents.controller.abort();
  out('claude_start', claudeStart);
  out('claude_events', claudeEvents.events);
  out('claude_invocations_default', fs.readFileSync(configDirRecord, 'utf8').trim().split(/\r?\n/));
  const rosterAfterClaude = JSON.parse(fs.readFileSync(path.join(dataDir, 'agents.json'), 'utf8'));
  const claudeId = rosterAfterClaude.agents.at(-1).id;
  out('claude_seat', await request(base, 'GET', `/api/agents/${claudeId}/seat`));

  const otherEvents = await eventStream(base);
  const otherStart = await request(base, 'POST', '/api/login', {
    workspaceId: 'probe', displayName: 'Other Claude', provider: 'claude', authType: 'oauth',
    claudeAccountId: 'new',
  });
  const otherPrompt = await otherEvents.until(event => event.type === 'login_prompt');
  const otherAnswer = await request(base, 'POST', `/api/login/prompts/${otherPrompt.promptId}`, { value: 'fake-code' });
  await otherEvents.until(event => event.type === 'login_completed');
  otherEvents.controller.abort();
  const accountsAfterOther = await request(base, 'GET', '/api/login/providers');
  const claudeAccounts = accountsAfterOther.body.providers.find(provider => provider.id === 'claude').accounts;
  const otherAccountId = claudeAccounts[0].id;
  out('claude_start_other', otherStart);
  out('claude_answer_other', otherAnswer);
  out('claude_events_other', otherEvents.events);
  out('claude_account_id', otherAccountId);
  out('claude_accounts_after_other', claudeAccounts);
  out('claude_invocations_other', fs.readFileSync(configDirRecord, 'utf8').trim().split(/\r?\n/));
  const rosterAfterOther = JSON.parse(fs.readFileSync(path.join(dataDir, 'agents.json'), 'utf8'));
  const otherClaudeId = rosterAfterOther.agents.at(-1).id;
  out('claude_seat_other', await request(base, 'GET', `/api/agents/${otherClaudeId}/seat`));

  const reusedEvents = await eventStream(base);
  const reusedStart = await request(base, 'POST', '/api/login', {
    workspaceId: 'probe', displayName: 'Reused Claude', provider: 'claude', authType: 'oauth',
    claudeAccountId: otherAccountId,
  });
  await reusedEvents.until(event => event.type === 'login_completed');
  reusedEvents.controller.abort();
  out('claude_start_reused', reusedStart);
  out('claude_events_reused', reusedEvents.events);
  out('claude_invocations_reused', fs.readFileSync(configDirRecord, 'utf8').trim().split(/\r?\n/));

  const finalState = await request(base, 'GET', '/api/login/state');
  out('final_state', finalState);

  fs.writeFileSync(stubbornMarker, 'yes');
  try { fs.unlinkSync(claudePidFile); } catch { /* absent */ }
  const stubbornEvents = await eventStream(base);
  const stubbornStart = await request(base, 'POST', '/api/login', {
    workspaceId: 'probe', displayName: 'Stubborn Claude', provider: 'claude', authType: 'oauth',
    claudeAccountId: 'new',
  });
  await stubbornEvents.until(event => event.type === 'login_prompt');
  const stubbornPid = Number(await waitFor(() => {
    try { return fs.readFileSync(claudePidFile, 'utf8').trim(); } catch { return ''; }
  }));
  out('stubborn_start', stubbornStart);
  out('stubborn_pid', stubbornPid);
  child.kill('SIGTERM');
  const backendExit = await closed;
  await waitFor(() => {
    try { process.kill(stubbornPid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
  });
  out('backend_exit', backendExit);
  out('stubborn_alive_after_backend', false);

  const evidence = [
    ...(claudeOnly ? [] : [JSON.stringify(kimiEvents.events), JSON.stringify(keyEvents.events),
      JSON.stringify(promptCancelEvents.events)]),
    JSON.stringify(claudeEvents.events), JSON.stringify(otherEvents.events), JSON.stringify(reusedEvents.events),
    JSON.stringify(finalState), stdout, stderr,
    fs.existsSync(path.join(dataDir, 'data', 'server-log.jsonl'))
      ? fs.readFileSync(path.join(dataDir, 'data', 'server-log.jsonl'), 'utf8') : '',
  ].join('\n');
  out('secret_scrub_hits', [secret, 'fake-code', 'CLAUDE_RAW_SECRET_MARKER']
    .reduce((count, value) => count + evidence.split(value).length - 1, 0));

  const noPiDir = path.join(root, 'no-pi-data');
  fs.mkdirSync(noPiDir);
  fs.writeFileSync(path.join(noPiDir, 'config.json'), JSON.stringify({
    host: '127.0.0.1', port: 0, tokenFile: path.join(noPiDir, 'auth.json'),
  }));
  fs.writeFileSync(path.join(noPiDir, 'auth.json'), JSON.stringify({ token }), { mode: 0o600 });
  const noPi = spawn(process.execPath, [path.join(ROOT, 'bin', 'mousecrew-server.js'), 'run', '--data-dir', noPiDir], {
    cwd: ROOT,
    env: {
      HOME: home, PATH: `${fakeBin}:/usr/bin:/bin`,
      TMPDIR: process.env.TMPDIR || os.tmpdir(), LANG: 'en_US.UTF-8',
      FAKE_CLAUDE_CONFIG_RECORD: configDirRecord,
      FAKE_CLAUDE_STUBBORN: path.join(root, 'no-stubborn'),
      FAKE_CLAUDE_PID_FILE: claudePidFile,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let noPiError = '';
  noPi.stderr.on('data', chunk => { noPiError += chunk; });
  const noPiClosed = new Promise(resolve => noPi.once('close', (code, signal) => resolve({ code, signal })));
  const noPiRuntime = await (async () => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try { return JSON.parse(fs.readFileSync(path.join(noPiDir, 'server.json'), 'utf8')); }
      catch { await new Promise(resolve => setTimeout(resolve, 25)); }
    }
    throw new Error(`no-Pi backend did not start: ${noPiError}`);
  })();
  out('no_pi_providers', await request(
    `http://127.0.0.1:${noPiRuntime.port}`, 'GET', '/api/login/providers',
  ));
  noPi.kill('SIGTERM');
  out('no_pi_backend_exit', await noPiClosed);
}

run().catch(async (error) => {
  if (child.exitCode === null) child.kill('SIGKILL');
  await closed;
  process.stderr.write(`${error.stack || error}\nbackend stdout:\n${stdout}\nbackend stderr:\n${stderr}\n`);
  process.exitCode = 1;
});
