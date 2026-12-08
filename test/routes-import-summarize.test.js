// 后台这条「用这扇窗自己的 pi 压一段」路由：预检、当场写头、保活行、结果分类、断线杀进程。
// 走生产装配（真的 createAgentsRouter 挂着真的 agent-import 路由、真的 run-command），
// 假的只有 pi 程序本身（test/fixtures/fake-pi-summarize.js），这张单不碰真模型、不碰她的登录。
const { assert, boot, fs, normalizeAgent, os, path, test } = require('./routes-helpers.cjs');
const ImportService = require('../desktop/main/ImportService');
const PiCompressor = require('../desktop/main/PiCompressor');
const buildCompressPrompt = require('../kit/import/buildCompressPrompt');
const readPiConversation = require('../kit/import/readPiConversation');
const { packageDirectory } = require('../src/lib/PiPackage');

const { SessionManager } = require(path.join(packageDirectory(path.resolve(
  __dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js',
)), 'dist', 'index.js'));

const FIXTURE = path.join(__dirname, 'fixtures', 'fake-pi-summarize.js');
const QUIET_FLAGS = [
  '--print', '--no-session', '--no-tools', '--no-extensions', '--no-skills',
  '--no-prompt-templates', '--no-context-files', '--no-mcp',
];

function piWindow(id, { dir, mode, reportPath, command, env = {} }) {
  return normalizeAgent({
    id, displayName: id, transport: 'local', runner: 'pi', permissions: 'never', workDir: dir,
    pi: {
      provider: 'provider-a', model: 'model-a',
      sessionDir: path.join(dir, 'pi-sessions'),
      extensions: [], args: ['--not-for-summarize'],
      command: command || [process.execPath, FIXTURE],
      env: {
        FAKE_PI_MODE: mode,
        FAKE_PI_REPORT: reportPath,
        PI_CODING_AGENT_DIR: path.join(dir, 'pi-coding-agent'),
        ...env,
      },
    },
  });
}

async function bootPi(t, { mode = 'ok', timing = {}, command, env, agents = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-summarize-route-'));
  const reportPath = path.join(dir, 'pi-report.json');
  const crew = [
    piWindow('pi-window', { dir, mode, reportPath, command, env }),
    ...agents.map(agent => normalizeAgent({
      id: agent.id, transport: agent.transport || 'local', runner: agent.runner,
      permissions: 'never', workDir: dir, repos: agent.repos,
      ...(agent.terminal ? { terminal: agent.terminal } : {}),
    })),
  ];
  const h = await boot(t, crew, { piSummary: timing });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const token = JSON.parse(fs.readFileSync(path.join(h.dir, 'auth.json'), 'utf8')).token;
  return { ...h, dir, reportPath, token };
}

function summarizeUrl(base, id) {
  return `${base}/api/agents/${id}/import/summarize`;
}

function postSummary(base, token, id, body, { signal } = {}) {
  return fetch(summarizeUrl(base, id), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
}

function readLines(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buffered = '';
  async function nextLine(limit = 10_000) {
    for (;;) {
      const boundary = buffered.indexOf('\n');
      if (boundary !== -1) {
        const line = buffered.slice(0, boundary);
        buffered = buffered.slice(boundary + 1);
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        events.push(event);
        return event;
      }
      let timer;
      const chunk = await Promise.race([
        reader.read(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('timed out waiting for an ndjson line')), limit);
        }),
      ]).finally(() => clearTimeout(timer));
      if (chunk.done) {
        if (!buffered.trim()) return null;
        const event = JSON.parse(buffered);
        buffered = '';
        events.push(event);
        return event;
      }
      buffered += decoder.decode(chunk.value, { stream: true });
    }
  }
  async function drain() {
    for (;;) {
      const event = await nextLine();
      if (!event) return events;
    }
  }
  return { events, nextLine, drain, cancel: () => reader.cancel() };
}

function writePiSession(file, texts) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const session = SessionManager.create('/known', path.dirname(file));
  texts.forEach((text, index) => {
    session.appendMessage({
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: [{ type: 'text', text }],
    });
  });
  fs.renameSync(session.sessionFile, file);
}

function sessionFileNamed(directory, sessionId) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      const found = sessionFileNamed(target, sessionId);
      if (found) return found;
    } else if (entry.name === `${sessionId}.jsonl`) {
      return target;
    }
  }
  return null;
}

async function reportOf(reportPath, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (fs.existsSync(reportPath)) {
      try {
        return JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      } catch { /* 正在写，下一轮再读 */ }
    }
    if (Date.now() > deadline) throw new Error(`fake pi never wrote ${reportPath}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

async function waitUntilGone(pid, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    if (Date.now() > deadline) throw new Error(`pi process ${pid} is still alive`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

test('summarize preflight: unknown, not local, not pi, and a bad prompt never start pi', async (t) => {
  const h = await bootPi(t, {
    agents: [
      { id: 'claude-window', runner: 'claude' },
      { id: 'terminal-window', transport: 'terminal', terminal: { adapter: 'none' } },
    ],
  });

  const unknown = await postSummary(h.base, h.token, 'nobody', { prompt: 'hi' });
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), { error: 'unknown agent' });

  const terminal = await postSummary(h.base, h.token, 'terminal-window', { prompt: 'hi' });
  assert.equal(terminal.status, 404);
  assert.deepEqual(await terminal.json(), { error: 'not a local agent' });

  const claude = await postSummary(h.base, h.token, 'claude-window', { prompt: 'hi' });
  assert.equal(claude.status, 409);
  assert.deepEqual(await claude.json(), { error: 'summarize needs a pi window', code: 'not_pi_window' });

  for (const body of [undefined, {}, { prompt: '' }, { prompt: '   ' }, { prompt: 42 }, { prompt: null }]) {
    const bad = await postSummary(h.base, h.token, 'pi-window', body);
    assert.equal(bad.status, 400, JSON.stringify(body));
    assert.equal((await bad.json()).error, 'prompt must be a non-empty string');
  }

  const scoped = await postSummary(h.base, h.ctx.scopedTokens.create('pi-window'), 'pi-window', { prompt: 'hi' });
  assert.equal(scoped.status, 403);
  assert.equal(fs.existsSync(h.reportPath), false, 'no preflight failure may start pi');
});

test('summarize runs this window\'s pi with the quiet flags and streams done', async (t) => {
  const h = await bootPi(t);
  const previous = process.env.ELECTRON_RUN_AS_NODE;
  process.env.ELECTRON_RUN_AS_NODE = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
    else process.env.ELECTRON_RUN_AS_NODE = previous;
  });

  const prompt = 'P'.repeat(1024 * 1024);
  const response = await postSummary(h.base, h.token, 'pi-window', { prompt });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/x-ndjson');
  const lines = readLines(response);
  const events = await lines.drain();
  assert.deepEqual(events.map(event => event.type), ['alive', 'done']);
  assert.equal(events[1].summary, 'FAKE-PI-SUMMARY');

  const report = await reportOf(h.reportPath);
  assert.deepEqual(report.argv, [...QUIET_FLAGS, '--provider', 'provider-a', '--model', 'model-a']);
  assert.equal(report.env.PI_CODING_AGENT_DIR, path.join(h.dir, 'pi-coding-agent'));
  assert.equal(report.env.ELECTRON_RUN_AS_NODE, null);
  assert.deepEqual(report.cwdEntries, []);
  assert.notEqual(report.cwd, h.dir);
  assert.equal(fs.existsSync(report.cwd), false, 'the per-chunk temp directory is removed after pi exits');
  assert.equal(report.stdinBytes, Buffer.byteLength(prompt));
});

test('summarize classifies an empty answer, a stderr failure, and an early exit', async (t) => {
  const empty = await bootPi(t, { mode: 'empty' });
  const emptyResponse = await postSummary(empty.base, empty.token, 'pi-window', { prompt: 'hi' });
  assert.equal(emptyResponse.status, 200);
  const emptyEvents = await readLines(emptyResponse).drain();
  assert.deepEqual(emptyEvents, [{ type: 'alive' }, { type: 'failed', category: 'output_error' }]);

  const stderr = await bootPi(t, { mode: 'stderr' });
  const stderrResponse = await postSummary(stderr.base, stderr.token, 'pi-window', { prompt: 'hi' });
  assert.equal(stderrResponse.status, 200);
  const stderrEvents = await readLines(stderrResponse).drain();
  assert.deepEqual(stderrEvents, [{ type: 'alive' }, { type: 'failed', category: 'exit_error' }]);
  const raw = JSON.stringify(stderrEvents);
  assert.equal(raw.includes('No API key found'), false, 'stderr text never reaches the response');
  assert.equal(raw.includes(stderr.dir), false, 'no absolute path reaches the response');

  const early = await bootPi(t, { mode: 'early-exit' });
  const earlyResponse = await postSummary(early.base, early.token, 'pi-window', { prompt: 'hi' });
  assert.equal(earlyResponse.status, 200);
  assert.deepEqual(await readLines(earlyResponse).drain(),
    [{ type: 'alive' }, { type: 'failed', category: 'exit_error' }]);
});

test('summarize reports process_error when pi cannot be started', async (t) => {
  const h = await bootPi(t, { command: [path.join(os.tmpdir(), 'mousecrew-no-such-pi-binary')] });
  const response = await postSummary(h.base, h.token, 'pi-window', { prompt: 'hi' });
  assert.equal(response.status, 200);
  assert.deepEqual(await readLines(response).drain(),
    [{ type: 'alive' }, { type: 'failed', category: 'process_error' }]);
});

test('summarize keeps the connection alive while pi is still working', async (t) => {
  const h = await bootPi(t, {
    mode: 'slow', env: { FAKE_PI_DELAY_MS: '2000' },
    timing: { aliveMs: 100, timeoutMs: 10_000 },
  });
  const response = await postSummary(h.base, h.token, 'pi-window', { prompt: 'hi' });
  assert.equal(response.status, 200);
  const lines = readLines(response);
  const first = await lines.nextLine();
  assert.deepEqual(first, { type: 'alive' });
  const second = await lines.nextLine();
  assert.deepEqual(second, { type: 'alive' });
  const report = await reportOf(h.reportPath);
  assert.doesNotThrow(() => process.kill(report.pid, 0),
    'pi is still running when the keep-alive line arrives');
  const events = await lines.drain();
  assert.ok(events.length >= 3, `expected keep-alive lines before done, got ${JSON.stringify(events)}`);
  assert.equal(events[events.length - 1].type, 'done');
});

test('summarize kills pi at the per-chunk deadline and reports timeout', async (t) => {
  const h = await bootPi(t, { mode: 'hold', timing: { timeoutMs: 2_000 } });
  const response = await postSummary(h.base, h.token, 'pi-window', { prompt: 'hi' });
  assert.equal(response.status, 200);
  const events = await readLines(response).drain();
  assert.equal(events[0].type, 'alive');
  assert.deepEqual(events[events.length - 1], { type: 'failed', category: 'timeout' });
  const report = await reportOf(h.reportPath);
  await waitUntilGone(report.pid);
});

test('summarize kills pi when the client goes away mid-chunk', async (t) => {
  const h = await bootPi(t, { mode: 'hold', timing: { timeoutMs: 20_000 } });
  const controller = new AbortController();
  const response = await postSummary(h.base, h.token, 'pi-window', { prompt: 'hi' },
    { signal: controller.signal });
  assert.equal(response.status, 200);
  const lines = readLines(response);
  assert.deepEqual(await lines.nextLine(), { type: 'alive' });
  const report = await reportOf(h.reportPath);
  controller.abort();
  await assert.rejects(() => lines.nextLine(5_000));
  await waitUntilGone(report.pid);
  assert.deepEqual(lines.events, [{ type: 'alive' }], 'nothing more is written after the client leaves');
});
test('the desktop import compresses through the real route and writes the session it reads back', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-summarize-e2e-'));
  const sessionDir = path.join(dir, 'pi-sessions');
  const source = path.join(dir, 'pi-source', 'long.jsonl');
  writePiSession(source, [
    `HER-OLD-1-${'x'.repeat(400)}`,
    `ANSWER-OLD-1-${'y'.repeat(400)}`,
    `HER-OLD-2-${'x'.repeat(400)}`,
    `ANSWER-OLD-2-${'y'.repeat(400)}`,
    'HER-TAIL',
  ]);

  const crew = [piWindow('pi-window', {
    dir, mode: 'ok', reportPath: path.join(dir, 'pi-report.json'),
    env: { FAKE_PI_COUNTER: path.join(dir, 'pi-counter') },
  })];
  const h = await boot(t, crew, {}, crew, { pi: { modelContextWindow: async () => 100 } });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const token = JSON.parse(fs.readFileSync(path.join(h.dir, 'auth.json'), 'utf8')).token;

  const events = [];
  const service = new ImportService({
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    connection: () => ({ baseUrl: h.base, token }),
    homeDir: dir,
    env: {},
    compressor: { compress: async () => { throw new Error('unexpected claude compression'); } },
    piCompressor: new PiCompressor({ buildPrompt: buildCompressPrompt }),
    sendEvent: (event) => events.push(event),
  });

  const plan = await service.planImport({ source: 'pi', windowId: 'pi-window', path: source });
  assert.equal(plan.fits, false);
  assert.ok(plan.compressCalls >= 2, `expected at least two chunks, got ${plan.compressCalls}`);
  const result = await service.importConversation({
    source: 'pi', windowId: 'pi-window', path: source, compress: true,
  });
  assert.equal(result.ok, true);

  const written = sessionFileNamed(sessionDir, result.sessionId);
  assert.ok(written, 'the compressed session was not written');
  const context = SessionManager.open(written, path.join(dir, 'reopened')).buildSessionContext().messages;
  assert.deepEqual(context.map((message) => message.role), ['compactionSummary', 'user']);
  assert.equal(context[0].summary, `FAKE-PI-SUMMARY-${plan.compressCalls}`,
    'the summary written is the one the last chunk came back with');
  assert.equal(context[1].content, 'HER-TAIL');
  assert.deepEqual((await readPiConversation(written)).messages.map((message) => message.text),
    [`FAKE-PI-SUMMARY-${plan.compressCalls}\n\nHER-TAIL`]);
  assert.deepEqual(events.map(({ phase, chunk }) => `${phase}-${chunk}`),
    Array.from({ length: plan.compressCalls }, (_, at) => [`started-${at + 1}`, `completed-${at + 1}`]).flat());
});
