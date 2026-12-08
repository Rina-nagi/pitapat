const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const identity = require('../desktop/main/AppIdentity');
const { execFile } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { app } = require('electron');

const ROOT = path.join(__dirname, '..');
const probeRoot = process.env.MOU174_APP_PROBE_ROOT;
if (!probeRoot || process.env.HOME !== path.join(probeRoot, 'home')) throw new Error('Isolated outer HOME is required');
const home = path.join(probeRoot, 'home');
const appData = path.join(probeRoot, 'app-data');
const userData = path.join(appData, identity.internalName);
const workspace = path.join(probeRoot, 'workspace');
const fakeBin = path.join(probeRoot, 'bin');
const pwned = path.join(probeRoot, 'pwned');
const secret = `!touch ${pwned}`;

for (const directory of [home, userData, workspace, fakeBin]) fs.mkdirSync(directory, { recursive: true });
fs.writeFileSync(path.join(fakeBin, 'claude'), '#!/bin/sh\nprintf \'{"loggedIn":false}\\n\'\n', { mode: 0o755 });
process.env.PATH = `${fakeBin}:/opt/homebrew/bin:/usr/bin:/bin`;
app.setPath('home', home);
app.setPath('appData', appData);

function out(label, value) {
  process.stdout.write(`${label}=${JSON.stringify(value)}\n`);
}

assert.equal(app.getPath('home'), home);
assert.equal(app.getPath('appData'), appData);
out('home_readback', app.getPath('home'));
out('appdata_readback', app.getPath('appData'));

require('../desktop/main/index');
assert.equal(app.getPath('userData'), userData);
out('userdata_readback', app.getPath('userData'));

async function waitFor(predicate, timeoutMs = 40_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('App login probe timed out');
}

async function request(base, token, method, route, body) {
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

async function eventStream(base, token) {
  const controller = new AbortController();
  const response = await fetch(`${base}/api/login/events`, {
    headers: { Authorization: `Bearer ${token}` }, signal: controller.signal,
  });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events = [];
  async function until(predicate, timeoutMs = 25_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const known = events.find(predicate);
      if (known) return known;
      const { done, value } = await reader.read();
      if (done) throw new Error('App login SSE ended');
      buffer += decoder.decode(value, { stream: true });
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = block.split('\n').find(line => line.startsWith('data: '));
        if (data) events.push(JSON.parse(data.slice(6)));
      }
    }
    throw new Error('App login event timed out');
  }
  return { controller, events, until };
}

function psEnvironment(pid) {
  return new Promise((resolve, reject) => {
    execFile('/bin/ps', ['-E', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

app.whenReady().then(async () => {
  const configFile = path.join(userData, 'config.json');
  const config = await waitFor(() => {
    try { return JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch { return null; }
  });
  const token = await waitFor(() => {
    try { return JSON.parse(fs.readFileSync(config.tokenFile, 'utf8')).token; } catch { return null; }
  });
  const base = `http://127.0.0.1:${config.port}`;
  await waitFor(async () => {
    try { return (await fetch(`${base}/healthz`)).ok; } catch { return false; }
  });

  const createdWorkspace = await request(base, token, 'POST', '/api/workspaces', {
    displayName: 'Probe', workDir: workspace,
  });
  const workspaceId = createdWorkspace.body.workspace.id;
  out('workspace', createdWorkspace);
  out('providers', await request(base, token, 'GET', '/api/login/providers'));
  out('models', await request(base, token, 'GET', '/api/login/models?provider=kimi-coding'));

  const kimiEvents = await eventStream(base, token);
  const kimiStart = await request(base, token, 'POST', '/api/login', {
    workspaceId, displayName: 'Kimi App Probe', provider: 'kimi-coding', authType: 'oauth',
  });
  const device = await kimiEvents.until(event => event.type === 'login_notification'
    && event.notification?.type === 'device_code');
  device.notification.userCode = '<redacted>';
  const kimiCancel = await request(base, token, 'DELETE', `/api/login/${kimiStart.body.loginId}`);
  await kimiEvents.until(event => event.type === 'login_cancelled');
  kimiEvents.controller.abort();
  out('kimi_start', kimiStart);
  out('kimi_events', kimiEvents.events);
  out('kimi_cancel', kimiCancel);

  const keyEvents = await eventStream(base, token);
  const keyStart = await request(base, token, 'POST', '/api/login', {
    workspaceId, displayName: 'Key App Probe', provider: 'deepseek', authType: 'api_key',
  });
  const prompt = await keyEvents.until(event => event.type === 'login_prompt');
  const keyAnswer = await request(base, token, 'POST', `/api/login/prompts/${prompt.promptId}`, { value: secret });
  await keyEvents.until(event => event.type === 'login_completed');
  keyEvents.controller.abort();
  out('key_start', keyStart);
  out('key_answer', keyAnswer);
  out('key_events', keyEvents.events);

  const auth = JSON.parse(fs.readFileSync(path.join(userData, 'pi-agent', 'auth.json'), 'utf8'));
  const resolverPath = path.join(
    ROOT, 'desktop', 'node_modules', '@earendil-works', 'pi-coding-agent',
    'dist', 'core', 'resolve-config-value.js',
  );
  const resolver = await import(pathToFileURL(resolverPath).href);
  out('key_literal_roundtrip', resolver.resolveConfigValueUncached(auth.deepseek.key) === secret);
  out('pwned_exists', fs.existsSync(pwned));
  const roster = JSON.parse(fs.readFileSync(path.join(userData, 'agents.json'), 'utf8'));
  const pi = roster.agents.at(-1).pi;
  out('app_window_pi', { command: pi.command, env: pi.env });

  const logRows = fs.readFileSync(path.join(userData, 'server-log.jsonl'), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line));
  const backendPid = Number(logRows.find(row => row.kind === 'server-start')?.text.match(/\bpid (\d+)\b/)?.[1]);
  const backendEnvironment = await psEnvironment(backendPid);
  out('backend_pid', backendPid);
  out('backend_PI_CODING_AGENT_DIR_count', backendEnvironment.includes('PI_CODING_AGENT_DIR') ? 1 : 0);
  out('backend_ELECTRON_RUN_AS_NODE_count', backendEnvironment.includes('ELECTRON_RUN_AS_NODE') ? 1 : 0);
  const evidence = [JSON.stringify(kimiEvents.events), JSON.stringify(keyEvents.events), fs.readFileSync(path.join(userData, 'server-log.jsonl'), 'utf8')].join('\n');
  out('secret_scrub_hits', evidence.split(secret).length - 1);
  app.quit();
}).catch((error) => {
  process.stderr.write(`${error.stack || error}\n`);
  app.exit(1);
});

setTimeout(() => {
  process.stderr.write('App login probe watchdog fired\n');
  app.exit(2);
}, 90_000).unref();
