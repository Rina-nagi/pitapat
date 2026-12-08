require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const zlib = require('node:zlib');

const PI_ROOT = path.resolve(__dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent');
const COMPACTION_MARKER = '【App 的提醒，不是她说的话】上下文快满了';

function fakeToken() {
  const payload = Buffer.from(JSON.stringify({
    'https://api.openai.com/auth': { chatgpt_account_id: 'mou223-probe-account' },
  })).toString('base64url');
  return `header.${payload}.signature`;
}

function requestBody(init) {
  const bytes = Buffer.from(init.body || '');
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return JSON.parse(zlib.zstdDecompressSync(bytes).toString('utf8'));
  }
}

function requestTools(body) {
  if (Array.isArray(body.tools)) return body.tools;
  if (!Array.isArray(body.input)) return [];
  const additional = body.input.find(item => (
    item && item.type === 'additional_tools' && Array.isArray(item.tools)
  ));
  return additional ? additional.tools : [];
}

function sse(events) {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function completedResponse(id, text, usage) {
  const item = {
    type: 'message',
    id: `${id}-item`,
    role: 'assistant',
    content: [{ type: 'output_text', text }],
    phase: 'final_answer',
  };
  return sse([
    { type: 'response.created', response: { id, status: 'in_progress' } },
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.output_text.delta', output_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: {
        id,
        status: 'completed',
        output: [item],
        usage: { input_tokens: usage - 10, output_tokens: 10, total_tokens: usage },
      },
    },
  ]);
}

function toolResponse(id, callNumber, totalTokens = 24 + callNumber) {
  const item = {
    type: 'function_call',
    id: `${id}-item`,
    call_id: `${id}-call`,
    name: 'probe_tool',
    arguments: '{}',
  };
  return sse([
    { type: 'response.created', response: { id, status: 'in_progress' } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...item, arguments: '' },
    },
    {
      type: 'response.function_call_arguments.delta',
      output_index: 0,
      delta: '{}',
    },
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: {
        id,
        status: 'completed',
        output: [item],
        usage: { input_tokens: totalTokens - 4, output_tokens: 4, total_tokens: totalTokens },
      },
    },
  ]);
}

function overflowResponse(id) {
  return sse([{
    type: 'response.failed',
    response: {
      id,
      status: 'failed',
      error: { code: 'context_length_exceeded', message: 'context length exceeded' },
    },
  }]);
}

function writeEvidence(name, data) {
  const directory = process.env.MOU303_EVIDENCE_DIR || process.env.MOU223_EVIDENCE_DIR;
  if (!directory) return;
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, `${name}.json`), `${JSON.stringify(data, null, 2)}\n`);
}

async function harness(t, { tool = false, captureLogs = false } = {}) {
  const pi = await import(pathToFileURL(path.join(PI_ROOT, 'dist/index.js')).href);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-pi-self-compaction-'));
  const sessionDir = path.join(root, 'sessions');
  const modelRuntime = await pi.ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerProvider('openai-codex', {
    apiKey: fakeToken(),
    baseUrl: 'https://mou223.invalid',
  });
  const settingsManager = pi.SettingsManager.inMemory({
    compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 1 },
    retry: { enabled: false },
    transport: 'sse',
    defaultTools: [],
  });
  const compactDirectory = path.join(root, 'compact');
  const extensionFlag = JSON.stringify({
    directory: compactDirectory,
    skillPath: path.resolve(__dirname, '../kit/seat/skills/mousecrew-compact/SKILL.md'),
    reminderPath: path.resolve(__dirname, '../kit/seat/compact-reminder.md'),
    locationPath: path.resolve(__dirname, '../kit/seat/compact-location.md'),
    fallbackPath: path.resolve(__dirname, '../kit/seat/recall-fallback.md'),
    openingHandoffFile: null,
  });
  let toolRunCount = 0;
  const turnEnds = [];
  const logs = [];
  const originalConsoleError = console.error;
  if (captureLogs) {
    console.error = (...args) => {
      logs.push(args.map(String).join(' '));
      originalConsoleError(...args);
    };
  }
  const extensionFactories = [piInstance => {
    piInstance.on('turn_end', (event, ctx) => {
      const branch = ctx.sessionManager.getBranch();
      turnEnds.push({
        turnIndex: event.turnIndex,
        outcome: event.outcome,
        stopReason: event.message.stopReason,
        messageEntryId: event.messageEntryId,
        toolResultEntryIds: [...event.toolResultEntryIds],
        usage: ctx.getContextUsage(),
        branchLeafId: branch.at(-1)?.id ?? null,
      });
    });
  }, ...(tool ? [piInstance => {
    piInstance.registerTool({
      name: 'probe_tool',
      label: 'probe_tool',
      description: 'A deterministic tool used only by the isolated compaction probe.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        toolRunCount += 1;
        return { content: [{ type: 'text', text: 'tool-result' }], details: {} };
      },
    });
  }] : [])];
  const services = await pi.createAgentSessionServices({
    cwd: root,
    agentDir: path.join(root, 'agent'),
    settingsManager,
    modelRuntime,
    extensionFlagValues: new Map([['mousecrew-self-compaction', extensionFlag]]),
    resourceLoaderOptions: {
      additionalExtensionPaths: [path.resolve(__dirname, '../kit/pi/selfCompaction.ts')],
      extensionFactories,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    },
  });
  const baseModel = modelRuntime.getModel('openai-codex', 'gpt-5.6-sol');
  const model = { ...baseModel, baseUrl: 'https://mou223.invalid', contextWindow: 100_000, maxTokens: 100_000 };
  const { session } = await pi.createAgentSessionFromServices({
    services,
    sessionManager: pi.SessionManager.create(root, sessionDir),
    model,
    noTools: tool ? undefined : 'all',
  });
  await session.bindExtensions({});
  const requests = [];
  const events = [];
  session.subscribe(event => {
    if (['compaction_start', 'compaction_end', 'agent_end', 'agent_settled'].includes(event.type)) {
      events.push(event);
    }
  });
  const originalFetch = globalThis.fetch;
  const heldResponses = new Set();
  let upstreamClosed = false;
  t.after(async () => {
    upstreamClosed = true;
    session.abort();
    for (const held of [...heldResponses]) {
      held.release(new Response('the fake upstream closed once this test ended', { status: 503 }));
    }
    let timer;
    await Promise.race([
      session.waitForIdle(),
      new Promise(resolve => { timer = setTimeout(resolve, 2_000); }),
    ]);
    clearTimeout(timer);
    globalThis.fetch = originalFetch;
    if (captureLogs) console.error = originalConsoleError;
    session.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    compactDirectory,
    model,
    session,
    requests,
    events,
    turnEnds,
    logs,
    toolRunCount: () => toolRunCount,
    prompt(text) {
      const prompt = session.prompt(text);
      prompt.catch(() => {});
      return prompt;
    },
    hold() {
      let settle;
      const promise = new Promise(resolve => { settle = resolve; });
      const held = {
        promise,
        release(value) {
          heldResponses.delete(held);
          settle(value);
        },
      };
      heldResponses.add(held);
      return held;
    },
    setFetch(handler) {
      globalThis.fetch = async (url, init = {}) => {
        if (upstreamClosed) throw new Error('the fake upstream is closed');
        const body = requestBody(init);
        requests.push({ url: String(url), body });
        return handler(body, requests.length);
      };
    },
  };
}

function responseBodies(harnessState) {
  return harnessState.requests.map(request => request.body);
}

const WAIT_LIMIT_MS = 12_000;

async function waitUntil({ what, until, now, watching = null }) {
  const startedAt = Date.now();
  let turn = null;
  if (watching) {
    const mark = outcome => {
      turn ??= { outcome, waited: Date.now() - startedAt };
    };
    watching.then(
      () => mark('ended'),
      error => mark(`ended with ${error instanceof Error ? error.message : String(error)}`),
    );
  }
  for (;;) {
    if (until()) return;
    const waited = Date.now() - startedAt;
    if (waited >= WAIT_LIMIT_MS) {
      const turnNote = turn ? `the turn ${turn.outcome} after ${turn.waited} ms` : 'the turn was still running';
      throw new Error(`waited ${waited} ms for ${what}, ${turnNote}; at that moment ${JSON.stringify(now())}`);
    }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

function assertResponsesShape(harnessState) {
  const bodies = responseBodies(harnessState);
  assert.ok(bodies.length > 0);
  for (const body of bodies) {
    assert.equal(typeof body.instructions, 'string');
    assert.ok(Array.isArray(body.input));
    if (body.prompt_cache_key !== undefined) {
      assert.equal(body.prompt_cache_key, harnessState.session.sessionId);
    }
    assert.equal(Object.hasOwn(body, 'previous_response_id'), false);
  }
}

test('real Pi threshold compacts between tool calls and continues the same turn', async t => {
  const state = await harness(t, { tool: true });
  state.setFetch((body, number) => {
    const serialized = JSON.stringify(body);
    const selfRequest = serialized.includes(COMPACTION_MARKER);
    if (number === 1) {
      assert.equal(selfRequest, false);
      assert.ok(requestTools(body).some(toolDefinition => toolDefinition.name === 'probe_tool'));
      return toolResponse('threshold-tool', 1, 84_000);
    }
    if (number === 2) {
      assert.equal(selfRequest, true);
      assert.equal(Object.hasOwn(body, 'max_output_tokens'), false);
      assert.deepEqual(body.reasoning, { effort: 'none', summary: 'auto' });
      return completedResponse('threshold-self', 'THRESHOLD-UNIQUE\n\n## 手上的事·详情\nDETAIL', 64);
    }
    assert.equal(number, 3);
    assert.equal(selfRequest, false);
    assert.equal(body.reasoning.effort, 'medium');
    return completedResponse('threshold-continuation', 'THRESHOLD-CONTINUATION', 48);
  });

  await state.prompt('begin');

  const bodies = responseBodies(state);
  assert.equal(bodies.length, 3);
  assert.equal(JSON.stringify(bodies[0]).includes(COMPACTION_MARKER), false);
  assert.equal(JSON.stringify(bodies[1]).includes(COMPACTION_MARKER), true);
  assert.equal(JSON.stringify(bodies[2]).includes(COMPACTION_MARKER), false);
  assert.equal(bodies[0].instructions, bodies[1].instructions);
  assert.equal(bodies[1].instructions, bodies[2].instructions);
  assert.deepEqual(requestTools(bodies[0]), requestTools(bodies[1]));
  assert.deepEqual(requestTools(bodies[1]), requestTools(bodies[2]));
  assert.deepEqual(bodies[0].input[0], bodies[1].input[0]);
  assert.deepEqual(bodies[1].input.slice(0, bodies[0].input.length), bodies[0].input);
  assert.notDeepEqual(bodies[1].reasoning, bodies[2].reasoning);
  assert.equal(bodies[2].reasoning.effort, 'medium');
  assert.equal(bodies[0].prompt_cache_key, bodies[1].prompt_cache_key);
  assert.equal(bodies[1].prompt_cache_key, bodies[2].prompt_cache_key);
  assert.ok(bodies[1].input.length > bodies[0].input.length);
  assert.ok(bodies[2].input.length < bodies[1].input.length);
  assertResponsesShape(state);

  const compaction = state.session.sessionManager.getBranch().find(entry => entry.type === 'compaction');
  assert.ok(compaction);
  assert.equal(compaction.fromHook, true);
  assert.equal(fs.readdirSync(state.compactDirectory).length, 1);
  const blockFile = compaction.details.mousecrewSelfCompaction.file;
  assert.equal(fs.readFileSync(blockFile, 'utf8'), 'THRESHOLD-UNIQUE\n\n## 手上的事·详情\nDETAIL');
  assert.match(compaction.summary, /THRESHOLD-UNIQUE/);
  assert.doesNotMatch(compaction.summary, /DETAIL/);
  assert.equal(state.toolRunCount(), 1);
  assert.ok(state.session.messages.some(message => (
    message.role === 'assistant'
      && message.content.some(block => block.type === 'text' && block.text.includes('THRESHOLD-CONTINUATION'))
  )));
  const compactionStart = state.events.findIndex(event => event.type === 'compaction_start');
  const compactionEnd = state.events.findIndex(event => event.type === 'compaction_end');
  const agentEnd = state.events.findIndex(event => event.type === 'agent_end');
  assert.ok(compactionStart >= 0);
  assert.ok(compactionEnd > compactionStart);
  assert.ok(agentEnd > compactionEnd);
  assert.deepEqual(state.events.filter(event => event.type === 'compaction_end').map(event => ({
    reason: event.reason,
    willRetry: event.willRetry,
  })), [{ reason: 'threshold', willRetry: false }]);

  writeEvidence('threshold-in-turn', {
    piVersion: require(path.join(PI_ROOT, 'package.json')).version,
    requests: bodies,
    entries: state.session.sessionManager.getBranch(),
    events: state.events,
  });
});

test('real Pi repeated compaction keeps the previous self-written block in the next request', async t => {
  const state = await harness(t, { tool: true });
  state.setFetch((body, number) => {
    if (number === 1 || number === 4) return toolResponse(`repeat-tool-${number}`, number, 84_000);
    if (number === 2) {
      return completedResponse(
        'repeat-first',
        'REPEAT-FIRST-SUMMARY\n\n## 手上的事·详情\nDETAIL',
        64,
      );
    }
    if (number === 5) {
      return completedResponse(
        'repeat-second',
        'REPEAT-SECOND-SUMMARY\n\n## 手上的事·详情\nDETAIL',
        64,
      );
    }
    return completedResponse(`repeat-final-${number}`, 'REPEAT-DONE', 48);
  });

  await state.prompt('first repeated-compaction turn');
  await state.prompt('second repeated-compaction turn');

  const bodies = responseBodies(state);
  assert.equal(bodies.length, 6);
  assert.equal(JSON.stringify(bodies[3].input).includes('REPEAT-FIRST-SUMMARY'), true);
  assert.equal(JSON.stringify(bodies[4].input).includes('REPEAT-FIRST-SUMMARY'), true);
  assert.equal(bodies[4].input.some(item => item.role === 'compactionSummary'), false);
  assert.equal(
    state.session.sessionManager.getBranch().filter(entry => entry.type === 'compaction').length,
    2,
  );
  assert.equal(state.toolRunCount(), 2);

  writeEvidence('repeated-compaction', {
    piVersion: require(path.join(PI_ROOT, 'package.json')).version,
    requests: bodies,
    entries: state.session.sessionManager.getBranch(),
    events: state.events,
  });
});

test('real Pi reduced compaction keeps the previous block before the reduced history', async t => {
  const state = await harness(t, { tool: true });
  state.setFetch((body, number) => {
    const serialized = JSON.stringify(body);
    const selfRequest = serialized.includes(COMPACTION_MARKER);
    const reducedRequest = serialized.includes('<conversation>');
    if (number === 1) return toolResponse('reduced-repeat-first-tool', number, 84_000);
    if (number === 2) {
      assert.equal(selfRequest, true);
      assert.equal(reducedRequest, false);
      return completedResponse(
        'reduced-repeat-first-self',
        'PRIOR-OVERFLOW-SUMMARY\n\n## 手上的事·详情\nDETAIL',
        64,
      );
    }
    if (number === 3) return completedResponse('reduced-repeat-first-final', 'FIRST-CONTINUATION', 48);
    if (number >= 4 && number <= 6) return toolResponse(`reduced-repeat-tool-${number}`, number);
    if (number === 7) {
      assert.equal(selfRequest, false);
      return overflowResponse('reduced-repeat-overflow');
    }
    if (number === 8) {
      assert.equal(selfRequest, true);
      assert.equal(reducedRequest, true);
      const priorIndex = body.input.findIndex(item => JSON.stringify(item).includes('PRIOR-OVERFLOW-SUMMARY'));
      const conversationIndex = body.input.findIndex(item => JSON.stringify(item).includes('<conversation>'));
      assert.ok(priorIndex >= 0);
      assert.ok(conversationIndex >= 0);
      assert.ok(priorIndex < conversationIndex);
      assert.equal(
        JSON.stringify(body.input).split('PRIOR-OVERFLOW-SUMMARY').length - 1,
        1,
      );
      return completedResponse(
        'reduced-repeat-second-self',
        'SECOND-OVERFLOW-SUMMARY\n\n## 手上的事·详情\nDETAIL',
        64,
      );
    }
    assert.equal(number, 9);
    assert.equal(selfRequest, false);
    return completedResponse('reduced-repeat-final', 'SECOND-CONTINUATION', 40);
  });

  await state.prompt('first reduced-repeat turn');
  await state.prompt('second reduced-repeat turn');

  const bodies = responseBodies(state);
  assert.equal(bodies.length, 9);
  assert.equal(state.session.sessionManager.getBranch().filter(entry => entry.type === 'compaction').length, 2);
  assert.equal(state.toolRunCount(), 4);
  assert.deepEqual(state.events.filter(event => event.type === 'compaction_end').map(event => ({
    reason: event.reason,
    willRetry: event.willRetry,
  })), [
    { reason: 'threshold', willRetry: false },
    { reason: 'overflow', willRetry: true },
  ]);

  writeEvidence('repeated-compaction-overflow', {
    piVersion: require(path.join(PI_ROOT, 'package.json')).version,
    requests: bodies,
    entries: state.session.sessionManager.getBranch(),
    events: state.events,
  });
});

test('three invalid full responses retry reduced self-compaction before native Pi compaction', async t => {
  const state = await harness(t, { tool: true });
  let foregroundRequests = 0;
  let fullSelfRequests = 0;
  let reducedSelfRequests = 0;
  let nativeRequests = 0;
  state.setFetch(body => {
    const serialized = JSON.stringify(body);
    const selfRequest = serialized.includes(COMPACTION_MARKER);
    const reducedRequest = serialized.includes('<conversation>');
    if (selfRequest && reducedRequest) {
      reducedSelfRequests += 1;
      return completedResponse('invalid-reduced-self', 'NOT A COMPACTION BLOCK', 32);
    }
    if (selfRequest) {
      fullSelfRequests += 1;
      return completedResponse(`invalid-full-self-${fullSelfRequests}`, 'NOT A COMPACTION BLOCK', 32);
    }
    if (/context summarization assistant/i.test(body.instructions)) {
      nativeRequests += 1;
      return completedResponse('native-after-invalid-self', 'NATIVE-PI-SUMMARY', 32);
    }
    foregroundRequests += 1;
    if (foregroundRequests === 1) {
      assert.ok(requestTools(body).some(toolDefinition => toolDefinition.name === 'probe_tool'));
      return toolResponse('invalid-then-native-tool', 1, 84_000);
    }
    assert.equal(foregroundRequests, 2);
    return completedResponse('continuation-after-native', 'CONTINUATION-AFTER-NATIVE', 40);
  });

  await state.prompt('run a tool, then compact in the middle of the turn');

  const bodies = responseBodies(state);
  assert.equal(bodies.length, 12);
  assert.equal(fullSelfRequests, 6);
  assert.equal(reducedSelfRequests, 3);
  assert.equal(nativeRequests, 1);
  assert.equal(foregroundRequests, 2);
  assertResponsesShape(state);
  assert.equal(bodies.filter(body => JSON.stringify(body).includes(COMPACTION_MARKER)).length, 9);
  assert.equal(bodies.filter(body => (
    JSON.stringify(body).includes(COMPACTION_MARKER)
      && JSON.stringify(body).includes('<conversation>')
  )).length, 3);

  const compaction = state.session.sessionManager.getBranch().find(entry => entry.type === 'compaction');
  assert.ok(compaction);
  assert.equal(compaction.fromHook, false);
  assert.equal(fs.readdirSync(state.compactDirectory).length, 0);
  assert.equal(state.toolRunCount(), 1);
  assert.ok(state.session.messages.some(message => (
    message.role === 'assistant'
      && message.content.some(block => block.type === 'text' && block.text.includes('CONTINUATION-AFTER-NATIVE'))
  )));
  const compactionStart = state.events.findIndex(event => event.type === 'compaction_start');
  const compactionEnd = state.events.findIndex(event => event.type === 'compaction_end');
  const agentEnd = state.events.findIndex(event => event.type === 'agent_end');
  assert.ok(compactionStart >= 0);
  assert.ok(compactionEnd > compactionStart);
  assert.ok(agentEnd > compactionEnd);

  writeEvidence('three-invalid-then-native-continuation', {
    piVersion: require(path.join(PI_ROOT, 'package.json')).version,
    requests: bodies,
    entries: state.session.sessionManager.getBranch(),
    events: state.events,
  });
});

test('real Pi overflow after three tool calls uses the prepared reduced context and continues', async t => {
  const state = await harness(t, { tool: true });
  state.setFetch((body, number) => {
    const serialized = JSON.stringify(body);
    const selfRequest = serialized.includes(COMPACTION_MARKER);
    if (number <= 3) {
      assert.equal(selfRequest, false);
      assert.ok(requestTools(body).some(toolDefinition => toolDefinition.name === 'probe_tool'));
      return toolResponse(`tool-${number}`, number);
    }
    if (number === 4) {
      assert.equal(selfRequest, false);
      return overflowResponse('overflow-response');
    }
    if (number === 5) {
      assert.equal(selfRequest, true);
      assert.ok(requestTools(body).some(toolDefinition => toolDefinition.name === 'probe_tool'));
      assert.ok(body.input.some(item => JSON.stringify(item).includes('<conversation>')));
      return completedResponse('overflow-self', 'OVERFLOW-UNIQUE\n\n## 手上的事·详情\nDETAIL', 64);
    }
    assert.equal(number, 6);
    assert.equal(selfRequest, false);
    return completedResponse('after-self', 'AFTER-OVERFLOW-CONTINUATION', 40);
  });

  await state.prompt('run three tool calls');

  const bodies = responseBodies(state);
  assert.equal(bodies.length, 6);
  assertResponsesShape(state);
  assert.equal(JSON.stringify(bodies[3]).includes(COMPACTION_MARKER), false);
  assert.equal(JSON.stringify(bodies[4]).includes(COMPACTION_MARKER), true);
  assert.equal(JSON.stringify(bodies[5]).includes(COMPACTION_MARKER), false);
  assert.equal(bodies[0].instructions, bodies[4].instructions);
  assert.deepEqual(requestTools(bodies[0]), requestTools(bodies[4]));
  assert.equal(bodies[0].prompt_cache_key, bodies[4].prompt_cache_key);
  const compaction = state.session.sessionManager.getBranch().find(entry => entry.type === 'compaction');
  assert.ok(compaction);
  assert.equal(compaction.fromHook, true);
  assert.match(compaction.summary, /OVERFLOW-UNIQUE/);
  assert.equal(fs.readdirSync(state.compactDirectory).length, 1);
  const blockFile = compaction.details.mousecrewSelfCompaction.file;
  assert.equal(fs.readFileSync(blockFile, 'utf8'), 'OVERFLOW-UNIQUE\n\n## 手上的事·详情\nDETAIL');
  assert.equal(state.requests.slice(0, 3).filter(request => requestTools(request.body).some(toolDefinition => (
    toolDefinition.name === 'probe_tool'
  ))).length, 3);
  assert.equal(state.toolRunCount(), 3);
  assert.ok(state.session.messages.some(message => (
    message.role === 'assistant'
      && message.content.some(block => block.type === 'text' && block.text.includes('AFTER-OVERFLOW-CONTINUATION'))
  )));
  assert.deepEqual(state.events.filter(event => event.type === 'compaction_end').map(event => ({
    reason: event.reason,
    willRetry: event.willRetry,
  })), [{ reason: 'overflow', willRetry: true }]);

  writeEvidence('overflow-three-tools', {
    piVersion: require(path.join(PI_ROOT, 'package.json')).version,
    requests: bodies,
    entries: state.session.sessionManager.getBranch(),
    events: state.events,
  });
});

test('real Pi prewrites at the second turn end, keeps the foreground moving, and consumes once', async t => {
  const state = await harness(t, { tool: true, captureLogs: true });
  let releasePrewrite;
  let foregroundRequests = 0;
  let selfRequests = 0;
  state.setFetch(body => {
    const selfRequest = JSON.stringify(body).includes(COMPACTION_MARKER);
    if (selfRequest) {
      selfRequests += 1;
      assert.equal(selfRequests, 1);
      const held = state.hold();
      releasePrewrite = () => held.release(completedResponse(
        'prewrite-block',
        'PREWRITE-UNIQUE\n\n## 手上的事·详情\nDETAIL',
        64,
      ));
      return held.promise;
    }
    foregroundRequests += 1;
    if (foregroundRequests === 1) {
      return toolResponse('prewrite-step-one', 1, 40_000);
    }
    if (foregroundRequests === 2) {
      return toolResponse('prewrite-step-two', 2, 60_000);
    }
    if (foregroundRequests === 3) {
      return toolResponse('prewrite-step-three', 3, 84_000);
    }
    if (foregroundRequests === 4) {
      return completedResponse('prewrite-step-four', 'PREWRITE-STEP-FOUR', 64);
    }
    assert.fail(`unexpected foreground request ${foregroundRequests}`);
  });

  const prompt = state.prompt('one four-step round');
  await waitUntil({
    what: 'the fourth request and a release handle for the prewrite it carries',
    until: () => state.requests.length >= 4 && typeof releasePrewrite === 'function',
    now: () => ({ requests: state.requests.length, release: typeof releasePrewrite }),
    watching: prompt,
  });
  const beforeRelease = responseBodies(state);
  assert.equal(beforeRelease.length, 4);
  const beforeReleaseKinds = beforeRelease.map(body => (
    JSON.stringify(body).includes(COMPACTION_MARKER) ? 'prewrite' : 'foreground'
  ));
  assert.deepEqual(beforeReleaseKinds, ['foreground', 'foreground', 'foreground', 'prewrite']);
  const prewriteBody = beforeRelease.find(body => JSON.stringify(body).includes(COMPACTION_MARKER));
  assert.equal(typeof prewriteBody.instructions, 'string');
  assert.ok(requestTools(prewriteBody).some(toolDefinition => toolDefinition.name === 'probe_tool'));
  assert.equal(prewriteBody.input.at(-2).type, 'function_call_output');
  assert.equal(prewriteBody.input.at(-2).call_id, 'prewrite-step-two-call');
  assert.match(JSON.stringify(prewriteBody.input.at(-1)), new RegExp(COMPACTION_MARKER));
  assert.doesNotMatch(JSON.stringify(prewriteBody.input), /prewrite-step-three-call/);
  assert.equal(state.logs.filter(line => line.includes('小机预写开始')).length, 1);
  assert.equal(state.turnEnds.length, 3);
  assert.ok(state.turnEnds[0].usage.tokens < 53_616);
  assert.equal(state.turnEnds[1].usage.tokens, 60_003);
  assert.ok(state.turnEnds[1].usage.tokens < 83_616);
  assert.equal(state.turnEnds[1].branchLeafId, state.turnEnds[1].toolResultEntryIds.at(-1));
  assert.equal(state.turnEnds[2].branchLeafId, state.turnEnds[2].toolResultEntryIds.at(-1));
  await waitUntil({
    what: 'compaction_start on the third turn end',
    until: () => state.events.some(event => event.type === 'compaction_start'),
    now: () => ({ events: state.events.map(event => event.type) }),
    watching: prompt,
  });
  releasePrewrite();
  await prompt;

  const bodies = responseBodies(state);
  assert.equal(bodies.length, 5);
  assert.equal(bodies.filter(body => JSON.stringify(body).includes(COMPACTION_MARKER)).length, 1);
  const compaction = state.session.sessionManager.getBranch().find(entry => entry.type === 'compaction');
  assert.ok(compaction);
  assert.equal(compaction.fromHook, true);
  assert.equal(compaction.details.mousecrewSelfCompaction.prewritten, true);
  assert.match(compaction.summary, /PREWRITE-UNIQUE/);
  assert.equal(fs.readdirSync(state.compactDirectory).length, 1);
  assert.equal(fs.readFileSync(compaction.details.mousecrewSelfCompaction.file, 'utf8'),
    'PREWRITE-UNIQUE\n\n## 手上的事·详情\nDETAIL');
  const entries = state.session.sessionManager.getBranch();
  const prewriteLeafIndex = entries.findIndex(entry => (
    entry.id === compaction.details.mousecrewSelfCompaction.prewriteBranchLeafId
  ));
  const compactionIndex = entries.findIndex(entry => entry.id === compaction.id);
  assert.ok(prewriteLeafIndex >= 0);
  assert.ok(compactionIndex > prewriteLeafIndex);
  assert.equal(entries[prewriteLeafIndex].id, state.turnEnds[1].toolResultEntryIds.at(-1));
  assert.equal(compaction.firstKeptEntryId, entries[prewriteLeafIndex + 1].id);
  const retained = entries.slice(prewriteLeafIndex + 1, compactionIndex);
  assert.deepEqual(retained.map(entry => entry.message?.role), ['assistant', 'toolResult']);
  assert.equal(retained[0].message.content[0].id, retained[1].message.toolCallId);
  assert.match(JSON.stringify(bodies[4].input), /PREWRITE-UNIQUE/);
  assert.ok(entries.slice(compactionIndex + 1).some(entry => (
    entry.type === 'message'
      && entry.message.role === 'assistant'
      && JSON.stringify(entry.message.content).includes('PREWRITE-STEP-FOUR')
  )));
  assert.equal(state.toolRunCount(), 3);

  writeEvidence('prewrite-consumed-between-turns', {
    piVersion: require(path.join(PI_ROOT, 'package.json')).version,
    requests: bodies,
    entries: state.session.sessionManager.getBranch(),
    events: state.events,
    turnEnds: state.turnEnds,
    logs: state.logs,
  });
});

test('real Pi still starts a prewrite when only the final turn crosses the lead line', async t => {
  const state = await harness(t, { tool: true, captureLogs: true });
  state.setFetch((body, number) => {
    const selfRequest = JSON.stringify(body).includes(COMPACTION_MARKER);
    if (number === 1) {
      assert.equal(selfRequest, false);
      return toolResponse('final-line-tool', 1, 40_000);
    }
    if (number === 2) {
      assert.equal(selfRequest, false);
      return completedResponse('final-line-answer', 'FINAL-LINE-ANSWER', 60_000);
    }
    assert.equal(number, 3);
    assert.equal(selfRequest, true);
    return completedResponse(
      'final-line-prewrite',
      'FINAL-LINE-PREWRITE\n\n## 手上的事·详情\nDETAIL',
      64,
    );
  });

  const prompt = state.prompt('cross only on the final step');
  await waitUntil({
    what: 'the third request, the prewrite of the final turn',
    until: () => state.requests.length === 3,
    now: () => ({ requests: state.requests.length }),
    watching: prompt,
  });
  await prompt;

  assert.equal(state.turnEnds.length, 2);
  assert.ok(state.turnEnds[0].usage.tokens < 53_616);
  assert.equal(state.turnEnds[1].usage.tokens, 60_000);
  assert.equal(state.logs.filter(line => line.includes('小机预写开始')).length, 1);
  assert.equal(responseBodies(state).filter(body => JSON.stringify(body).includes(COMPACTION_MARKER)).length, 1);
});

test('real Pi does not prewrite an error turn even when its projected context is over the lead line', async t => {
  const state = await harness(t, { captureLogs: true });
  state.setFetch((_body, number) => {
    assert.equal(number, 1);
    return new Response('fake upstream failed', { status: 500 });
  });

  await state.prompt('x'.repeat(220_000));

  assert.equal(state.turnEnds.length, 1);
  assert.equal(state.turnEnds[0].stopReason, 'error');
  assert.ok(state.turnEnds[0].usage.tokens > 53_616);
  assert.equal(state.logs.some(line => line.includes('小机预写开始')), false);
  assert.equal(state.requests.length, 1);
});

test('real Pi cancellation preserves a late prewrite for the next compaction', async t => {
  const state = await harness(t);
  let releasePrewrite;
  state.setFetch((body, number) => {
    const selfRequest = JSON.stringify(body).includes(COMPACTION_MARKER);
    if (number === 1) {
      assert.equal(selfRequest, false);
      return completedResponse('abort-first', 'ABORT-FIRST-TURN', 80_000);
    }
    if (number === 2) {
      assert.equal(selfRequest, true);
      const held = state.hold();
      releasePrewrite = () => held.release(completedResponse(
        'abort-late-prewrite',
        'ABORT-LATE-PREWRITE\n\n## 手上的事·详情\nDETAIL',
        64,
      ));
      return held.promise;
    }
    if (number === 3) {
      assert.equal(selfRequest, false);
      return completedResponse('abort-second', 'ABORT-SECOND-TURN', 84_000);
    }
    if (number === 4) {
      assert.equal(selfRequest, false);
      return completedResponse('abort-after', 'ABORT-AFTER-COMPACTION', 64);
    }
    assert.fail(`unexpected request ${number}`);
  });

  await state.prompt('abort first completed round');
  await waitUntil({
    what: 'the second request and a release handle for the prewrite it carries',
    until: () => state.requests.length >= 2 && typeof releasePrewrite === 'function',
    now: () => ({ requests: state.requests.length, release: typeof releasePrewrite }),
  });
  const secondPrompt = state.prompt('abort second completed round');
  await waitUntil({
    what: 'the third request and compaction_start',
    until: () => state.requests.length >= 3
      && state.events.some(event => event.type === 'compaction_start'),
    now: () => ({ requests: state.requests.length, events: state.events.map(event => event.type) }),
    watching: secondPrompt,
  });
  state.session.abortCompaction();

  const settled = await Promise.race([
    secondPrompt.then(() => 'settled'),
    new Promise(resolve => setTimeout(() => resolve('timed out'), 1_000)),
  ]);
  assert.equal(settled, 'settled');
  assert.equal(state.session.sessionManager.getBranch().filter(entry => entry.type === 'compaction').length, 0);
  assert.equal(fs.existsSync(state.compactDirectory), false);
  assert.deepEqual(state.events.filter(event => event.type === 'compaction_end').map(event => ({
    reason: event.reason,
    aborted: event.aborted,
    willRetry: event.willRetry,
  })), [{ reason: 'threshold', aborted: true, willRetry: false }]);

  releasePrewrite();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fs.existsSync(state.compactDirectory), false);
  assert.equal(state.requests.length, 3);

  await state.prompt('consume the late prewrite');
  const compaction = state.session.sessionManager.getBranch().find(entry => entry.type === 'compaction');
  assert.ok(compaction);
  assert.equal(compaction.details.mousecrewSelfCompaction.prewritten, true);
  assert.match(compaction.summary, /ABORT-LATE-PREWRITE/);
  assert.equal(fs.readdirSync(state.compactDirectory).length, 1);
  assert.match(JSON.stringify(responseBodies(state)[3].input), /ABORT-LATE-PREWRITE/);
  assert.match(JSON.stringify(responseBodies(state)[3].input), /abort second completed round/);

  writeEvidence('prewrite-aborted-before-write', {
    piVersion: require(path.join(PI_ROOT, 'package.json')).version,
    requests: responseBodies(state),
    entries: state.session.sessionManager.getBranch(),
    events: state.events,
  });
});

test('real Pi preserves steer then follow-up queued while prewrite compaction waits', async t => {
  const state = await harness(t);
  let releasePrewrite;
  state.setFetch((body, number) => {
    const selfRequest = JSON.stringify(body).includes(COMPACTION_MARKER);
    if (number === 1) {
      assert.equal(selfRequest, false);
      return completedResponse('queue-first', 'QUEUE-FIRST-TURN', 80_000);
    }
    if (number === 2) {
      assert.equal(selfRequest, true);
      const held = state.hold();
      releasePrewrite = () => held.release(completedResponse(
        'queue-prewrite',
        'QUEUE-PREWRITE\n\n## 手上的事·详情\nDETAIL',
        64,
      ));
      return held.promise;
    }
    if (number === 3) {
      assert.equal(selfRequest, false);
      return completedResponse('queue-second', 'QUEUE-SECOND-TURN', 84_000);
    }
    if (number === 4) {
      assert.equal(selfRequest, false);
      return completedResponse('queue-steer', 'QUEUE-STEER-ANSWER', 64);
    }
    if (number === 5) {
      assert.equal(selfRequest, false);
      return completedResponse('queue-follow-up', 'QUEUE-FOLLOW-UP-ANSWER', 64);
    }
    assert.fail(`unexpected request ${number}`);
  });

  await state.prompt('queue first completed round');
  await waitUntil({
    what: 'the second request and a release handle for the prewrite it carries',
    until: () => state.requests.length >= 2 && typeof releasePrewrite === 'function',
    now: () => ({ requests: state.requests.length, release: typeof releasePrewrite }),
  });
  const secondPrompt = state.prompt('queue second completed round');
  await waitUntil({
    what: 'the third request and compaction_start',
    until: () => state.requests.length >= 3
      && state.events.some(event => event.type === 'compaction_start'),
    now: () => ({ requests: state.requests.length, events: state.events.map(event => event.type) }),
    watching: secondPrompt,
  });
  const steer = state.session.steer('STEER-DURING-COMPACTION');
  const followUp = state.session.followUp('FOLLOW-UP-DURING-COMPACTION');
  releasePrewrite();
  await Promise.all([secondPrompt, steer, followUp]);
  await waitUntil({
    what: 'the fifth request, the follow-up after the steer',
    until: () => state.requests.length >= 5,
    now: () => ({ requests: state.requests.length }),
  });

  const bodies = responseBodies(state);
  assert.match(JSON.stringify(bodies[3].input), /STEER-DURING-COMPACTION/);
  assert.doesNotMatch(JSON.stringify(bodies[3].input), /FOLLOW-UP-DURING-COMPACTION/);
  assert.match(JSON.stringify(bodies[4].input), /FOLLOW-UP-DURING-COMPACTION/);
  assert.ok(state.session.sessionManager.getBranch().some(entry => (
    entry.type === 'message'
      && entry.message.role === 'user'
      && JSON.stringify(entry.message.content).includes('STEER-DURING-COMPACTION')
  )));
  assert.ok(state.session.sessionManager.getBranch().some(entry => (
    entry.type === 'message'
      && entry.message.role === 'user'
      && JSON.stringify(entry.message.content).includes('FOLLOW-UP-DURING-COMPACTION')
  )));
  assert.equal(fs.readdirSync(state.compactDirectory).length, 1);

  writeEvidence('prewrite-queued-steer-follow-up', {
    piVersion: require(path.join(PI_ROOT, 'package.json')).version,
    requests: bodies,
    entries: state.session.sessionManager.getBranch(),
    events: state.events,
  });
});

test('real Pi prewrite failure returns to the full then reduced self-compaction path', async t => {
  const state = await harness(t);
  state.setFetch((body, number) => {
    const serialized = JSON.stringify(body);
    const selfRequest = serialized.includes(COMPACTION_MARKER);
    const reducedRequest = serialized.includes('<conversation>');
    if (number === 1) return completedResponse('prewrite-failure-first', 'FIRST-ROUND', 80_000);
    if (number === 2) {
      assert.equal(selfRequest, true);
      throw new Error('prewrite upstream unavailable');
    }
    if (number === 3) {
      assert.equal(selfRequest, false);
      return completedResponse('prewrite-failure-second', 'SECOND-ROUND', 84_000);
    }
    if (number === 4) {
      assert.equal(selfRequest, true);
      throw new Error('second prewrite upstream unavailable');
    }
    if (number >= 5 && number <= 7) {
      assert.equal(selfRequest, true);
      assert.equal(reducedRequest, false);
      return completedResponse(`prewrite-full-failure-${number}`, 'FULL WITHOUT DETAILS', 32);
    }
    assert.equal(number, 8);
    assert.equal(selfRequest, true);
    assert.equal(reducedRequest, true);
    return completedResponse(
      'prewrite-reduced-success',
      'REDUCED-AFTER-PREWRITE-FAILURE\n\n## 手上的事·详情\nDETAIL',
      64,
    );
  });

  const firstRound = state.prompt('first round before prewrite failure');
  await waitUntil({
    what: 'the second request, the prewrite the first round starts',
    until: () => state.requests.length >= 2,
    now: () => ({ requests: state.requests.length }),
    watching: firstRound,
  });
  await firstRound;
  await state.prompt('second round after prewrite failure');

  const bodies = responseBodies(state);
  assert.equal(bodies.length, 8);
  const compaction = state.session.sessionManager.getBranch().find(entry => entry.type === 'compaction');
  assert.ok(compaction);
  assert.equal(compaction.fromHook, true);
  assert.equal(compaction.details.mousecrewSelfCompaction.prewritten, undefined);
  assert.match(compaction.summary, /REDUCED-AFTER-PREWRITE-FAILURE/);
  assert.equal(fs.readdirSync(state.compactDirectory).length, 1);
  assert.equal(JSON.stringify(bodies[3]).includes('<conversation>'), false);
  assert.equal(JSON.stringify(bodies[7]).includes('<conversation>'), true);

  writeEvidence('prewrite-failure-reduced-fallback', {
    piVersion: require(path.join(PI_ROOT, 'package.json')).version,
    requests: bodies,
    entries: state.session.sessionManager.getBranch(),
    events: state.events,
  });
});
