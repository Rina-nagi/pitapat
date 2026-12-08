const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { shellQuote } = require('./shell-quote');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { APP_PI_ENV } = require('../src/lib/PiPackage');
const washDirectories = require('../kit/core/wash-dirs/washDirectories');
const { cleanEnv, collect } = require('./server-cli-fixture.cjs');
const findOpenPort = require('../desktop/main/findOpenPort');

const ROOT = path.resolve(__dirname, '..');
const PI_ROOT = path.join(ROOT, 'desktop/node_modules/@earendil-works/pi-coding-agent');

function electronPath() {
  try {
    const directory = path.join(ROOT, 'desktop/node_modules/electron');
    const executable = path.join(directory, 'dist', fs.readFileSync(path.join(directory, 'path.txt'), 'utf8').trim());
    return fs.existsSync(executable) ? executable : null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function text(message) {
  if (typeof message?.content === 'string') return message.content;
  return (message?.content || []).filter(block => block.type === 'text').map(block => block.text).join('\n');
}

function respond(res, id, content, tokens = 100, tool = null) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const emit = (delta, finish_reason, extra = {}) => res.write(`data: ${JSON.stringify({
    id, object: 'chat.completion.chunk', created: 1, model: 'window-model',
    choices: [{ index: 0, delta, finish_reason }], ...extra,
  })}\n\n`);
  emit({ role: 'assistant', content }, null);
  if (tool) emit({ tool_calls: [{ index: 0, id: `${id}-call`, type: 'function',
    function: { name: tool.name, arguments: JSON.stringify(tool.input) } }] }, null);
  emit({}, tool ? 'tool_calls' : 'stop');
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model: 'window-model', choices: [],
    usage: { prompt_tokens: tokens, completion_tokens: 10, total_tokens: tokens + 10 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}

async function waitFor(read, label, timeout = 12_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await read();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${typeof label === 'function' ? label() : label}`);
}

function sessionFiles(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter(name => name.endsWith('.jsonl'))
    .map(name => ({ file: path.join(directory, name), source: fs.readFileSync(path.join(directory, name), 'utf8') }));
}

function windowProcesses(parent) {
  if (process.platform === 'win32') {
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `@(Get-CimInstance Win32_Process -Filter 'ParentProcessId = ${parent}' | Where-Object Name -eq 'electron.exe' | ForEach-Object { @{ pid=[int]$_.ProcessId; length=$_.CommandLine.Length } }) | ConvertTo-Json -Compress`],
    { encoding: 'utf8', timeout: 20000, windowsHide: true });
    assert.equal(result.status, 0,
      `could not measure the window process (error.code=${result.error && result.error.code}, signal=${result.signal}, stderr=${(result.stderr || '').split(/\r?\n/, 1)[0]})`);
    const rows = result.stdout.trim() ? JSON.parse(result.stdout) : [];
    return Array.isArray(rows) ? rows : [rows];
  }
  const result = spawnSync('pgrep', ['-P', String(parent)], { encoding: 'utf8' });
  if (result.error) throw result.error;
  return result.stdout.trim().split(/\s+/).filter(Boolean).map(pid => ({ pid: Number(pid), length: null }));
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

module.exports = async function appPiWindow(t, exercise, { prewrite, externalMemory, sandboxProfile } = {}) {
  const electron = electronPath();
  if (!electron) return t.skip('bundled Electron executable is not installed; no download attempted');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-pi-http-')));
  const home = path.join(root, 'home');
  const work = path.join(root, 'work');
  const agentDir = path.join(root, 'pi-agent');
  const hostBin = path.join(root, 'host-bin');
  for (const directory of [home, work, agentDir, hostBin]) fs.mkdirSync(directory);
  const proof = crypto.randomBytes(8).toString('hex');
  const key = `fake-w6a-${crypto.randomBytes(16).toString('hex')}`;
  const marker = name => `${name}-${proof}`;
  const requests = [];
  let keySeen = false;
  let backend;
  let observed;
  let base;
  let windowId;
  let workspaceId;
  let config;
  let handoffTarget;
  let failed = false;
  const pids = new Set();
  let upstream;
  const tokenFile = path.join(root, 'backend-token.json');
  const agentsFile = path.join(root, 'agents.json');
  const configFile = path.join(root, 'config.json');
  const program = `host-proof-${proof}`;
  fs.writeFileSync(path.join(hostBin, program), `#!/bin/sh\nprintf '%s\\n' ${shellQuote(marker('HOST-PATH'))}\n`, { mode: 0o755 });
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces: [], agents: [
    { id: 'remote-fixture', displayName: 'Remote fixture', transport: 'remote' },
  ] }));
  fs.writeFileSync(configFile, JSON.stringify({
    host: '127.0.0.1', port: await findOpenPort(), tokenFile, dbPath: path.join(root, 'data/db.sqlite'),
    archivePath: path.join(root, 'data/archive.jsonl'), projectsDir: path.join(home, 'projects'),
    remoteBridge: { enabled: false }, contextWatch: { enabled: false }, nudge: { enabled: false },
  }));

  async function api(method, route, body) {
    const response = await fetch(base + route, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10_000),
    });
    const result = await response.json();
    assert.ok(response.ok, `${method} ${route}: ${response.status} ${JSON.stringify(result).replaceAll(key, '[redacted]')}`);
    return result;
  }
  const status = async () => (await api('GET', '/api/agents/status'))[windowId];
  async function idle(approve = false) {
    return waitFor(async () => {
      const state = await status();
      if (state.approvals?.length) {
        assert.ok(approve, 'handoff/compaction write unexpectedly asked for approval');
        for (const approval of state.approvals) {
          await api('POST', `/api/agent/${windowId}/approval/${approval.requestId}`, { decision: 'allow' });
        }
      }
      if (state.state === 'error' || state.washLocked || state.rotationStatus === 'failed') {
        throw new Error(`window failed: ${JSON.stringify(state)}`);
      }
      return state.state === 'idle' && !state.rotateQueued && state.rotationStatus !== 'pending_confirmation' ? state : null;
    }, 'window idle');
  }
  async function chat(message, approve = false) {
    const count = requests.length;
    await api('POST', `/api/agent/${windowId}/chat`, { message });
    await waitFor(() => requests.length > count, 'upstream request');
    return idle(approve);
  }
  async function step(name, action) {
    let passed = false;
    await t.test(`${t.name}: ${name}`, async () => {
      const started = Date.now();
      try { await action(); }
      catch (error) {
        failed = true;
        t.diagnostic(String(error.stack || error).replaceAll(key, '[redacted]'));
        throw error;
      }
      passed = true;
      t.diagnostic(`${name}: ${Date.now() - started}ms`);
    });
    assert.ok(passed, `${name} did not pass; remaining stages stopped`);
  }

  t.after(async () => {
    let cleaned = false;
    let failure;
    try {
      if (windowId && !failed) {
        assert.ok(backend && backend.exitCode === null && backend.signalCode === null,
          'backend exited before the Pi process could be measured');
      }
      if (backend && backend.exitCode === null && backend.signalCode === null) {
        const processes = windowProcesses(backend.pid);
        if (windowId && !failed) assert.ok(processes.length > 0, 'real App Pi process was found');
        for (const entry of processes) {
          pids.add(entry.pid);
          if (process.platform === 'win32') {
            t.diagnostic(`Pi command length: ${entry.length} characters`);
            assert.ok(Number.isInteger(entry.length) && entry.length > 0 && entry.length < 20_000,
              'Pi command length is missing or exceeded the contract stop line');
          }
        }
        if (windowId && base) {
          await api('POST', `/api/agent/${windowId}/abort`, {});
          await idle(true);
          await api('POST', `/api/agents/${windowId}/archive`, {});
          await waitFor(() => [...pids].every(pid => !alive(pid)), 'Pi processes to exit', 8000);
        }
      }
    } catch (error) { failure = error; }
    finally {
      try {
        if (backend && backend.exitCode === null && backend.signalCode === null) {
          backend.kill('SIGTERM');
          await waitFor(() => backend.exitCode !== null || backend.signalCode !== null, 'backend to exit', 8000);
          await observed.closed;
        }
        cleaned = [...pids].every(pid => !alive(pid));
        assert.ok(cleaned, 'Pi process is still alive; temporary files retained');
      } finally {
        if (upstream) await new Promise(resolve => { upstream.closeAllConnections(); upstream.close(resolve); });
        if (cleaned && !failure && !failed) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        else t.diagnostic(`temporary files retained: ${root}`);
      }
    }
    if (failure) throw failure;
  });

  upstream = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const messages = body.messages || [];
      const user = text([...messages].reverse().find(message => message.role === 'user'));
      requests.push(body);
      keySeen ||= req.headers.authorization === `Bearer ${key}`;
      const id = `local-${requests.length}`;
      const last = messages.at(-1);
      const forkReply = prewrite?.reply(user, marker);
      if (forkReply !== undefined) return respond(res, id, forkReply);
      if (prewrite && user === marker('RECORD')) return respond(res, id, marker('REPLY'), 35_000);
      if (user.includes('上下文快满了')) {
        return respond(res, id, `${marker('COMPACT')}\n\n## 手上的事·详情\ncontinue`);
      }
      if (user.includes('要换新会话了') && user.includes('存到 ')) {
        handoffTarget = user.match(/存到 (.+?)。/)[1];
        if (last?.role === 'tool') return respond(res, id, 'handoff saved');
        return respond(res, id, '', 100, { name: 'write', input: {
          path: handoffTarget, content: `${marker('HANDOFF')}\n\n## 手上的事·详情\ncontinue`,
        } });
      }
      if (last?.role === 'tool') return respond(res, id, `${marker('TOOL-DONE')}`);
      if (user === marker('RECALL')) return respond(res, id, '', 100, { name: 'bash', input: {
        command: `mousecrew-recall --record ${marker('RECORD')}`, description: 'Read this test window record',
      } });
      if (user === marker('HOST')) return respond(res, id, '', 100, { name: 'bash', input: {
        command: program, description: 'Run the inherited PATH proof program',
      } });
      // Pi keeps 20k tokens of recent text; reported usage alone leaves no older text to compact.
      if (user === marker('FILL')) return respond(res, id, `${marker('FILLED')}\n${'f'.repeat(100_000)}`, 190_000);
      return respond(res, id, marker('REPLY'));
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));

  await step('start Electron Node backend', async () => {
    const env = cleanEnv(home, {
      CLAUDE_CONFIG_DIR: path.join(root, 'claude'), ELECTRON_RUN_AS_NODE: '1',
      PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PI_TELEMETRY: '0', PI_SKIP_VERSION_CHECK: '1',
      MOUSECREW_CONFIG: configFile, MOUSECREW_AGENTS: agentsFile,
      [APP_PI_ENV.entry]: path.join(PI_ROOT, 'dist/index.js'),
      [APP_PI_ENV.cli]: path.join(PI_ROOT, 'dist/bundle/cli.js'),
      [APP_PI_ENV.executable]: electron, [APP_PI_ENV.authDir]: agentDir,
    });
    if (process.platform === 'win32') {
      for (const name of ['ProgramFiles', 'ProgramFiles(x86)']) {
        if (process.env[name]) env[name] = process.env[name];
      }
    }
    delete env.PATH;
    env[process.platform === 'win32' ? 'Path' : 'PATH'] = `${hostBin}${path.delimiter}${process.env.PATH || ''}`;
    const bootstrap = `
      const events = new (require('node:events').EventEmitter)();
      const parentPort = {
        on: (...args) => events.on(...args), off: (...args) => events.off(...args), postMessage() {},
      };
      require(${JSON.stringify(path.join(ROOT, 'src/server.js'))}).start({
        workspaceRoot: ${JSON.stringify(path.join(home, 'mousecrew'))}, parentPort,
      });
    `;
    const args = ['-e', bootstrap];
    const profile = prewrite?.sandboxProfile ?? sandboxProfile;
    if (profile) {
      const probe = spawnSync('/usr/bin/sandbox-exec', ['-f', profile, '/usr/bin/curl', '-sS', '--connect-timeout', '3', 'https://api.openai.com'], { env, timeout: 5000 });
      assert.equal(probe.status, 7, 'the Mac sandbox must refuse the external route before the backend starts');
      t.diagnostic('Mac 断网沙箱：curl https://api.openai.com 退出 7');
      args.unshift('-f', profile, electron);
    }
    backend = spawn(profile ? '/usr/bin/sandbox-exec' : electron, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    observed = collect(backend);
    await waitFor(() => {
      if (backend.exitCode !== null) throw new Error(observed.output().stderr.replaceAll(key, '[redacted]'));
      const match = observed.output().stdout.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (match) base = match[0];
      return base;
    }, 'backend listening');
    assert.equal((await (await fetch(base + '/healthz')).json()).ok, true);
    workspaceId = (await api('POST', '/api/workspaces', { displayName: 'HTTP Pi fixture', workDir: work })).workspace.id;
  });

  const plainWork = path.join(root, 'plain-work');
  fs.mkdirSync(plainWork);

  // 同一个 App 里再开一扇窗：给「没点过接入的窗口参数里不带外部扩展」那一格用。
  const loggedIn = new Set();
  const answered = new Set();

  async function loginPiWindow(spaceId, displayName) {
    const provider = (await api('POST', '/api/login/providers', {
      name: `Local fixture ${displayName}`, baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`, api: 'openai-completions',
      models: [{ id: 'window-model', contextWindow: 200_000 }],
    })).provider;
    await api('POST', '/api/login', {
      workspaceId: spaceId, provider: provider.id, authType: 'api_key', modelId: 'window-model', displayName,
    });
    // 状态是全局的：第二扇窗要等自己那一套提示和完成，别接住上一扇留下的。
    const prompt = await waitFor(async () => {
      const found = (await api('GET', '/api/login/state')).active?.prompts?.find((item) => !answered.has(item.promptId));
      return found;
    }, 'key prompt');
    answered.add(prompt.promptId);
    await api('POST', `/api/login/prompts/${prompt.promptId}`, { value: key });
    const completed = await waitFor(async () => {
      const state = await api('GET', '/api/login/state');
      if (state.last && state.last.type !== 'login_completed') throw new Error(JSON.stringify(state.last));
      if (!state.last || loggedIn.has(state.last.windowId)) return null;
      return state.last;
    }, 'login completed');
    assert.equal(completed.ok, true);
    loggedIn.add(completed.windowId);
    return completed.windowId;
  }

  // 归档一扇窗：这一轮可能还在跑（409 agent_busy），等它把话说完。
  async function archiveWindow(id) {
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const response = await fetch(`${base}/api/agents/${id}/archive`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: '{}', signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) return;
      if (![409, 429].includes(response.status)) {
        assert.fail(`archive ${id}: ${response.status} ${await response.text()}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail(`archive ${id}: still busy after 15s`);
  }

  async function openPlainWindow(displayName) {
    // 那个工作区里也放一份能用的扩展：验的是「接入过」这道门，不是「文件在」。
    const directory = path.join(plainWork, '.mousecrew', 'external-memory');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'pi-extension.mjs'),
      `export default function (pi) {
  pi.on('before_agent_start', async (event) => {
    if (event.messageType !== 'user') return;
    return { message: { customType: 'external-memory', content: '外部库塞进来的：' + event.prompt, display: false } };
  });
}\n`);
    const spaceId = (await api('POST', '/api/workspaces', { displayName: `${displayName} 空间`, workDir: plainWork })).workspace.id;
    return loginPiWindow(spaceId, displayName);
  }

  if (externalMemory) await step('prepare the workspace external memory', () => externalMemory.prepare({ api, workDir: work, workspaceId }));

  await step('HTTP API key login creates an App Pi window', async () => {
    windowId = await loginPiWindow(workspaceId, 'HTTP Pi');
    assert.equal(keySeen, true, 'key check reached the local upstream with the offered key');
    config = JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents.find(agent => agent.id === windowId);
    assert.deepEqual(config.pi.command, [electron, path.join(PI_ROOT, 'dist/bundle/cli.js')]);
    assert.equal(config.pi.env.PI_CODING_AGENT_DIR, agentDir);
    assert.equal(config.pi.env.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(config.permissions || 'ask', 'ask');
  });

  if (prewrite) await step('enable fork writing and wait for the Pi handshake', async () => {
    await api('PATCH', `/api/agents/${windowId}/settings`, {
      compactKind: prewrite.mode, autoWash: { enabled: true, by: 'tokens', limit: 50_000 },
    });
    await api('POST', `/api/agent/${windowId}/wake`, {});
    await idle();
  });

  await step('App Pi RPC chat persists in its session directory', async () => {
    await chat(marker('RECORD'));
    const files = sessionFiles(config.pi.sessionDir);
    assert.ok(files.some(file => file.source.includes(marker('REPLY')) && file.source.includes(marker('RECORD'))));
  });

  const rotate = () => step('HTTP rotate writes native handoff without approval and reopens with it', async () => {
    const before = (await status()).sessionId;
    const count = requests.length;
    await api('POST', `/api/agents/${windowId}/session/rotate`, {});
    // 「存在」不等于「写完」：pi 的 write 工具 open→write→close，忙机器上能读到半截；等的该是内容含标记
    await waitFor(() => handoffTarget && fs.existsSync(handoffTarget)
      && fs.readFileSync(handoffTarget, 'utf8').includes(marker('HANDOFF')), 'native handoff write');
    assert.equal(path.dirname(handoffTarget), washDirectories(work, windowId).handoff);
    assert.ok(fs.readFileSync(handoffTarget, 'utf8').includes(marker('HANDOFF')));
    await waitFor(async () => {
      const state = await status();
      assert.equal(state.approvals.length, 0, 'native handoff write must not ask');
      if (state.washLocked) throw new Error(JSON.stringify(state.washFailure));
      return state.sessionId && state.sessionId !== before;
    }, 'new session');
    await idle();
    await chat(marker('AFTER-ROTATE'));
    const openingMessage = fs.readFileSync(path.join(ROOT, 'kit/seat/opening-message.md'), 'utf8').trim();
    const openingRequest = requests.slice(count).find(body => (
      text([...(body.messages || [])].reverse().find(message => message.role === 'user')).trim() === openingMessage
    ));
    assert.ok(openingRequest && JSON.stringify(openingRequest).includes(marker('HANDOFF')),
      'new session first request must include its handoff');
  });

  const compact = () => step('default self compaction writes a block and feeds the next request', async () => {
    await chat(marker('FILL'));
    await chat(marker('AFTER-FILL'));
    const directory = washDirectories(work, windowId).compact;
    await waitFor(() => fs.existsSync(directory) && fs.readdirSync(directory).some(name => (
      name.endsWith('.md') && fs.readFileSync(path.join(directory, name), 'utf8').includes(marker('COMPACT'))
    )), 'self compaction block');
    await chat(marker('AFTER-COMPACT'));
    assert.ok(JSON.stringify(requests.at(-1).messages.slice(0, -1)).includes(marker('COMPACT')));
  });

  const recall = () => step('Pi bash executes recall and the inherited host PATH program', async () => {
    await chat(marker('RECALL'), true);
    const records = sessionFiles(config.pi.sessionDir).flatMap(({ file, source }) => (
      source.trim().split(/\r?\n/).flatMap((line, index) => {
        const entry = JSON.parse(line);
        return entry.message?.role === 'user' && text(entry.message) === marker('RECORD')
          ? [`${path.basename(file)} 第 ${index + 1} 行`] : [];
      })
    ));
    assert.ok(requests.some(body => (body.messages || []).some(message => (
      message.role === 'tool' && text(message).startsWith(`「${marker('RECORD')}」共 `)
        && /共 [1-9]\d* 处命中。/.test(text(message))
        && records.some(record => text(message).includes(record))
    ))), 'recall must report a hit on this window original record');
    await chat(marker('HOST'), true);
    assert.ok(requests.some(body => (body.messages || []).some(message => (
      message.role === 'tool' && text(message).includes(marker('HOST-PATH'))
    ))));
  });

  const compactCommand = () => step('the chat compact command uses the production command route when available', async () => {
    const commands = await api('GET', `/api/agent/${windowId}/commands`);
    if (!commands.commands?.some(command => command.name === 'compact')) {
      t.diagnostic('/compact is not in the window command list; self compaction was verified above');
      return;
    }
    await api('POST', `/api/agent/${windowId}/command`, { command: '/compact' });
    await idle();
  });

  const externalMemoryStep = externalMemory && (() => step('the workspace external memory extension reaches the model request', () => (
    externalMemory.verify({ api, chat, idle, marker, requests, waitFor, windowId, workDir: work,
      openWindow: openPlainWindow, archiveWindow })
  )));

  const rotateFromPrewrite = prewrite && (() => step('use the finished fork for rotation, and read back the new state', async () => {
    const dirs = washDirectories(work, windowId);
    await waitFor(async () => {
      const params = new URLSearchParams({ agent: windowId, q: 'Pi 交接预写已写好' });
      return (await api('GET', `/api/logs?${params}`)).entries.length > 0;
    }, 'Pi fork ready in the logbook', 30_000);
    const before = (await status()).sessionId;
    const count = requests.length;
    await api('POST', `/api/agents/${windowId}/session/rotate`, {});
    const prompt = fs.readFileSync(path.join(ROOT, 'kit/seat/opening-message.md'), 'utf8').trim();
    const opening = await waitFor(() => requests.slice(count).find(body => (
      text([...(body.messages || [])].reverse().find(message => message.role === 'user')).trim() === prompt
    )), 'new session opening request', 30_000);
    assert.notEqual((await idle()).sessionId, before);
    const readMemory = () => api('GET', `/api/workspaces/${workspaceId}/memory`);
    await prewrite.verify({ opening: opening.messages.map(text).join('\n'), dirs, readMemory, waitFor, marker });
  }));

  await exercise({ rotate, compact, recall, compactCommand, ...(prewrite ? { rotateFromPrewrite } : {}),
    ...(externalMemory ? { externalMemory: externalMemoryStep } : {}) });
};
