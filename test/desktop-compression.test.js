const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const ClaudeCompressor = require('../desktop/main/ClaudeCompressor');
const PiCompressor = require('../desktop/main/PiCompressor');
const ImportService = require('../desktop/main/ImportService');
const buildCompressPrompt = require('../kit/import/buildCompressPrompt');

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-compression-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function scriptedSpawn(scripts, calls, onSpawn = () => {}) {
  return (command, args, options) => {
    const script = scripts[calls.length];
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kills = 0;
    child.kill = () => {
      child.kills += 1;
      queueMicrotask(() => child.emit('close', null));
      return true;
    };
    const call = { command, args, options, child, prompt: '' };
    calls.push(call);
    onSpawn(call);
    child.stdin.on('data', (data) => { call.prompt += data.toString(); });
    child.stdin.on('finish', () => {
      if (script.hold) return;
      if (script.stdoutChunks) {
        for (const chunk of script.stdoutChunks) child.stdout.write(chunk);
        child.stdout.end();
      } else if (script.stdout !== undefined) child.stdout.end(script.stdout);
      else child.stdout.end(JSON.stringify({ result: script.result, is_error: script.isError }));
      child.stderr.end(script.stderr || '');
      queueMicrotask(() => child.emit('close', script.code ?? 0));
    });
    return child;
  };
}

function normalized(text, role, second) {
  return {
    role,
    text,
    timestamp: `2026-01-01T00:00:0${second}.000Z`,
    estimatedTokens: Math.ceil(Buffer.byteLength(text, 'utf8') / 3),
  };
}

function conversation() {
  const texts = [
    'CAT_IS_NOVA', 'OLD_REPLY_A', 'OLD_FACT_BB', 'OLD_REPLY_C',
    'LATE_FACT_D', 'LATE_REPLY_E', 'TAIL_FACT_F',
  ];
  return {
    uuid: 'long-conversation',
    name: 'Long conversation',
    created_at: '2026-01-01T00:00:00.000Z',
    chat_messages: texts.map((text, index) => ({
      sender: index % 2 === 0 ? 'human' : 'assistant',
      created_at: `2026-01-01T00:00:0${index + 1}.000Z`,
      content: [{ type: 'text', text }],
    })),
  };
}

function exportConversation(root) {
  const file = path.join(root, 'conversations.json');
  fs.writeFileSync(file, JSON.stringify([conversation()]));
  return file;
}

function claudeSeat(root) {
  return {
    runner: 'claude',
    contextLimit: 30,
    contextWindow: 30,
    workDir: path.join(root, 'workspace'),
    claudeHome: path.join(root, 'claude-home'),
    claudeHomeExplicit: false,
  };
}

function piSeat(root) {
  return {
    runner: 'pi',
    contextWindow: 30,
    workDir: path.join(root, 'workspace'),
    pi: {
      sessionDir: path.join(root, '.mousecrew', 'sessions', 'pi-window'),
      provider: 'provider-a',
      model: 'model-a',
    },
  };
}

function serviceWith({
  root, compressor, piCompressor, events = [], requests = [], adopt,
  seat = claudeSeat(root), fetchImpl, sendEvent,
}) {
  return new ImportService({
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    connection: () => ({ baseUrl: 'http://127.0.0.1:12345', token: 'token' }),
    homeDir: root,
    env: {},
    fetchImpl,
    compressor: compressor || { compress: async () => { throw new Error('unexpected compression'); } },
    piCompressor: piCompressor || { compress: async () => { throw new Error('unexpected pi compression'); } },
    sendEvent: sendEvent || ((event) => events.push(event)),
    serverRequest: async (method, route, body) => {
      requests.push({ method, route, body });
      if (method === 'GET') return seat;
      if (adopt) return adopt(body);
      return { ok: true };
    },
  });
}

function importArgs(file) {
  return {
    source: 'web', filePath: file, uuid: 'long-conversation', windowId: 'seat', compress: true,
  };
}

test('Claude compression uses fixed process options and rolls summaries across chunks', async (t) => {
  const root = temporaryRoot(t);
  const calls = [];
  const progress = [];
  let locateCalls = 0;
  const firstOutput = Buffer.from(JSON.stringify({ result: '猫叫青禾' }));
  const splitAt = firstOutput.indexOf(Buffer.from('猫')) + 1;
  const compressor = new ClaudeCompressor({
    locator: { locate: async () => { locateCalls += 1; return '/bin/claude'; } },
    cwd: path.join(root, 'compress-cwd'),
    buildPrompt: buildCompressPrompt,
    env: { BASE_MARKER: 'kept' },
    spawnImpl: scriptedSpawn([
      { stdoutChunks: [firstOutput.subarray(0, splitAt), firstOutput.subarray(splitAt)] },
      { result: 'FINAL_SUMMARY' },
    ], calls),
  });
  const result = await compressor.compress({
    chunks: [
      [normalized('ORIGINAL_ONE', 'user', 1)],
      [normalized('ORIGINAL_TWO', 'assistant', 2)],
    ],
    claudeHome: path.join(root, 'claude-home'),
    claudeHomeExplicit: true,
    onProgress: (event) => progress.push(event),
  });

  assert.equal(result, 'FINAL_SUMMARY');
  assert.equal(locateCalls, 1);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args, [
    '-p', '--no-session-persistence', '--tools', '', '--strict-mcp-config',
    '--output-format', 'json',
  ]);
  assert.equal(calls[0].options.cwd, path.join(root, 'compress-cwd'));
  assert.equal(calls[0].options.env.BASE_MARKER, 'kept');
  assert.equal(calls[0].options.env.CLAUDE_CONFIG_DIR, path.join(root, 'claude-home'));
  assert.match(calls[0].prompt, /ORIGINAL_ONE/);
  assert.doesNotMatch(calls[0].prompt, /Previous compact memory|猫叫青禾/);
  assert.match(calls[1].prompt, /## Previous compact memory\n\n猫叫青禾/);
  assert.match(calls[1].prompt, /ORIGINAL_TWO/);
  assert.deepEqual(progress, [
    { phase: 'started', chunk: 1, totalChunks: 2 },
    { phase: 'completed', chunk: 1, totalChunks: 2 },
    { phase: 'started', chunk: 2, totalChunks: 2 },
    { phase: 'completed', chunk: 2, totalChunks: 2 },
  ]);
});

test('compressed import writes the final summary with retained originals, then adopts once', async (t) => {
  const root = temporaryRoot(t);
  const calls = [];
  const events = [];
  const requests = [];
  const compressor = new ClaudeCompressor({
    locator: { locate: async () => '/bin/claude' },
    cwd: path.join(root, 'compress-cwd'),
    buildPrompt: buildCompressPrompt,
    env: { BASE_MARKER: 'kept' },
    spawnImpl: scriptedSpawn([
      { result: 'FIRST_SUMMARY' },
      { result: 'FINAL_SUMMARY' },
    ], calls),
  });
  const service = serviceWith({ root, compressor, events, requests });
  const result = await service.importConversation(importArgs(exportConversation(root)));

  assert.equal(calls.length, 2);
  assert.equal(Object.hasOwn(calls[0].options.env, 'CLAUDE_CONFIG_DIR'), false);
  assert.equal(result.ok, true);
  const adoption = requests.filter(({ method }) => method === 'POST');
  assert.equal(adoption.length, 1);
  assert.equal(adoption[0].body.sessionId, result.sessionId);
  const sessionFile = path.join(
    root, 'claude-home', 'projects', path.join(root, 'workspace').replace(/[^A-Za-z0-9]/g, '-'),
    `${result.sessionId}.jsonl`,
  );
  const rows = fs.readFileSync(sessionFile, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows[0].subtype, 'compact_boundary');
  assert.equal(rows[1].message.content, 'FINAL_SUMMARY');
  assert.deepEqual(rows.slice(2).map((row) => (
    typeof row.message.content === 'string' ? row.message.content : row.message.content[0].text
  )), ['LATE_FACT_D', 'LATE_REPLY_E', 'TAIL_FACT_F']);
  assert.equal(events.length, 4);
  assert.ok(events.every(({ type }) => type === 'compression_progress'));
});

test('a later compression failure exposes only its chunk category and writes nothing', async (t) => {
  const root = temporaryRoot(t);
  const calls = [];
  const requests = [];
  const compressor = new ClaudeCompressor({
    locator: { locate: async () => '/bin/claude' },
    cwd: path.join(root, 'compress-cwd'),
    buildPrompt: buildCompressPrompt,
    spawnImpl: scriptedSpawn([
      { result: 'PRIVATE_SUMMARY_MARKER' },
      { code: 1, stderr: 'PRIVATE_ORIGINAL_MARKER' },
    ], calls),
  });
  const service = serviceWith({ root, compressor, requests });
  const promise = service.importConversation(importArgs(exportConversation(root)));

  await assert.rejects(promise, (error) => {
    assert.equal(error.code, 'compression_failed');
    assert.equal(error.category, 'exit_error');
    assert.equal(error.message, '会话压缩失败（第 2 / 共 2 块）：exit_error');
    assert.doesNotMatch(error.message, /CAT_IS_NOVA|PRIVATE_SUMMARY_MARKER|PRIVATE_ORIGINAL_MARKER/);
    return true;
  });
  assert.equal(requests.filter(({ method }) => method === 'POST').length, 0);
  assert.equal(fs.existsSync(path.join(root, 'claude-home', 'projects')), false);
});

test('one active compression rejects a second import and cancellation kills without writing', async (t) => {
  const root = temporaryRoot(t);
  const calls = [];
  const requests = [];
  let spawned;
  const childSpawned = new Promise((resolve) => { spawned = resolve; });
  const compressor = new ClaudeCompressor({
    locator: { locate: async () => '/bin/claude' },
    cwd: path.join(root, 'compress-cwd'),
    buildPrompt: buildCompressPrompt,
    spawnImpl: scriptedSpawn([{ hold: true }], calls, spawned),
  });
  const service = serviceWith({ root, compressor, requests });
  const args = importArgs(exportConversation(root));
  const first = service.importConversation(args);
  await childSpawned;

  await assert.rejects(service.importConversation(args), { message: '已有会话正在压缩，请等完成后再导入。' });
  assert.equal(service.cancelCompression(), true);
  await assert.rejects(first, { code: 'compression_cancelled', message: '会话压缩已取消。' });
  assert.equal(calls[0].child.kills, 1);
  assert.equal(service.cancelCompression(), false);
  assert.equal(requests.filter(({ method }) => method === 'POST').length, 0);
  assert.equal(fs.existsSync(path.join(root, 'claude-home', 'projects')), false);
});

test('single-flight ownership lasts through adoption and releases after it settles', async (t) => {
  const root = temporaryRoot(t);
  const calls = [];
  const requests = [];
  let adoptionStarted;
  let releaseAdoption;
  const started = new Promise((resolve) => { adoptionStarted = resolve; });
  const adoption = new Promise((resolve) => { releaseAdoption = resolve; });
  let adoptionCalls = 0;
  const compressor = new ClaudeCompressor({
    locator: { locate: async () => '/bin/claude' },
    cwd: path.join(root, 'compress-cwd'),
    buildPrompt: buildCompressPrompt,
    spawnImpl: scriptedSpawn([
      { result: 'FIRST_SUMMARY' }, { result: 'FINAL_SUMMARY' },
      { result: 'NEXT_FIRST_SUMMARY' }, { result: 'NEXT_FINAL_SUMMARY' },
    ], calls),
  });
  const service = serviceWith({
    root,
    compressor,
    requests,
    adopt: async () => {
      adoptionCalls += 1;
      if (adoptionCalls === 1) {
        adoptionStarted();
        return adoption;
      }
      return { ok: true };
    },
  });
  const args = importArgs(exportConversation(root));
  const first = service.importConversation(args);
  await started;

  await assert.rejects(service.importConversation(args), { message: '已有会话正在压缩，请等完成后再导入。' });
  assert.equal(calls.length, 2);
  assert.equal(adoptionCalls, 1);
  releaseAdoption({ ok: true });
  await first;

  assert.equal((await service.importConversation(args)).ok, true);
  assert.equal(calls.length, 4);
  assert.equal(adoptionCalls, 2);
});

function summaryResponse(events) {
  return new Response(events.map((event) => `${JSON.stringify(event)}\n`).join(''));
}

function piService({
  root, calls = [], events = [], requests = [], adopt, respond,
}) {
  const control = {};
  const service = serviceWith({
    root,
    seat: piSeat(root),
    events,
    requests,
    adopt,
    piCompressor: new PiCompressor({ buildPrompt: buildCompressPrompt }),
    fetchImpl: async (url, options) => {
      const call = { url, options, prompt: JSON.parse(options.body).prompt };
      calls.push(call);
      return respond(calls.length, options);
    },
  });
  control.cancel = () => service.cancelCompression();
  return { service, calls, events, requests, control };
}

test('a pi window compresses through its own窗口 pi and keeps the last summary with the tail', async (t) => {
  const root = temporaryRoot(t);
  const events = [];
  const requests = [];
  const { service, calls } = piService({
    root,
    events,
    requests,
    respond: (n) => summaryResponse([
      { type: 'alive' },
      { type: 'done', summary: n === 1 ? 'FIRST_SUMMARY' : 'FINAL_SUMMARY' },
    ]),
  });

  const result = await service.importConversation(importArgs(exportConversation(root)));

  assert.equal(result.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'http://127.0.0.1:12345/api/agents/seat/import/summarize');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer token');
  assert.doesNotMatch(calls[0].prompt, /Previous compact memory/);
  assert.match(calls[1].prompt, /## Previous compact memory\n\nFIRST_SUMMARY/);
  assert.deepEqual(events.map(({ type, phase, chunk }) => `${type}:${phase}:${chunk}`), [
    'compression_progress:started:1', 'compression_progress:completed:1',
    'compression_progress:started:2', 'compression_progress:completed:2',
  ]);
  const written = path.join(
    root, '.mousecrew', 'sessions', 'pi-window', `${result.sessionId}.jsonl`,
  );
  const rows = fs.readFileSync(written, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows[0].type, 'session');
  assert.equal(rows.at(-1).type, 'compaction');
  assert.equal(rows.at(-1).summary, 'FINAL_SUMMARY');
  const kept = rows.filter((row) => row.type === 'message').map((row) => (
    typeof row.message.content === 'string' ? row.message.content : row.message.content[0].text
  ));
  assert.deepEqual(kept, ['LATE_FACT_D', 'LATE_REPLY_E', 'TAIL_FACT_F']);
  assert.equal(requests.filter(({ method }) => method === 'POST').length, 1);
});

test('pi compression failures keep only the category and the chunk, and write nothing', async (t) => {
  const cases = [
    ['post 抛了', () => { throw new Error('PRIVATE_ORIGINAL_MARKER'); }, 1, 'connection_error'],
    ['不是 200', () => new Response('PRIVATE_ORIGINAL_MARKER', { status: 409 }), 1, 'connection_error'],
    ['流里没有 done / failed', () => summaryResponse([{ type: 'alive' }]), 1, 'connection_error'],
    ['读了 alive 就断流', () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"type":"alive"}\n'));
        controller.error(new Error('PRIVATE_ORIGINAL_MARKER'));
      },
    })), 1, 'connection_error'],
    ['有一行解析不了', () => new Response('{"type":"alive"}\nPRIVATE_ORIGINAL_MARKER\n'), 1, 'connection_error'],
    ['后台回 failed', (n) => (n === 1
      ? summaryResponse([{ type: 'done', summary: 'FIRST_SUMMARY' }])
      : summaryResponse([{ type: 'failed', category: 'exit_error' }])), 2, 'exit_error'],
  ];
  for (const [name, respond, chunk, category] of cases) {
    const root = temporaryRoot(t);
    const { service, requests } = piService({ root, respond });
    await assert.rejects(service.importConversation(importArgs(exportConversation(root))), (error) => {
      assert.equal(error.code, 'compression_failed', name);
      assert.equal(error.category, category, name);
      assert.equal(error.chunk, chunk, name);
      assert.equal(error.message, `会话压缩失败（第 ${chunk} / 共 2 块）：${category}`, name);
      assert.doesNotMatch(error.message, /PRIVATE_ORIGINAL_MARKER|CAT_IS_NOVA|FIRST_SUMMARY/, name);
      return true;
    });
    assert.equal(requests.filter(({ method }) => method === 'POST').length, 0, name);
    assert.equal(fs.existsSync(path.join(root, '.mousecrew')), false, name);
  }
});

test('cancelling a pi compression aborts the backend request, rejects a second import, and writes nothing', async (t) => {
  const root = temporaryRoot(t);
  const { service, calls, control } = piService({
    root,
    respond: (n, options) => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"type":"alive"}\n'));
          options.signal.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')));
        },
      });
      return new Response(stream);
    },
  });
  const args = importArgs(exportConversation(root));
  const first = service.importConversation(args);
  await assert.rejects(service.importConversation(args), { message: '已有会话正在压缩，请等完成后再导入。' });

  control.cancel();

  await assert.rejects(first, { code: 'compression_cancelled', message: '会话压缩已取消。' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.signal.aborted, true);
  assert.equal(service.cancelCompression(), false);
  assert.equal(fs.existsSync(path.join(root, '.mousecrew')), false);
});

test('cancelling between chunks or after the last summary writes nothing', async (t) => {
  for (const cancelAfter of [1, 2]) {
    const root = temporaryRoot(t);
    const prompts = [];
    let control;
    const service = serviceWith({
      root,
      seat: piSeat(root),
      piCompressor: new PiCompressor({ buildPrompt: buildCompressPrompt }),
      sendEvent: (event) => {
        if (event.phase === 'completed' && event.chunk === cancelAfter) control.cancel();
      },
      fetchImpl: async (url, options) => {
        prompts.push(JSON.parse(options.body).prompt);
        return summaryResponse([{ type: 'done', summary: `SUMMARY-${prompts.length}` }]);
      },
    });
    control = { cancel: () => service.cancelCompression() };

    await assert.rejects(service.importConversation(importArgs(exportConversation(root))), {
      code: 'compression_cancelled', message: '会话压缩已取消。',
    });
    assert.equal(prompts.length, cancelAfter, `cancelAfter=${cancelAfter}`);
    assert.equal(fs.existsSync(path.join(root, '.mousecrew')), false, `cancelAfter=${cancelAfter}`);
  }
});
