const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const CodexRemoteCompaction = require('../kit/core/codex-compaction/CodexRemoteCompaction');

const KIND = 'mousecrew-codex-compaction/v1';

function packageItem(value = 'opaque') {
  return { type: 'compaction', id: `pkg-${value}`, encrypted_content: value };
}

function user(text) {
  return { role: 'user', content: [{ type: 'input_text', text }] };
}

function placeholder(summary) {
  return user(`The conversation history before this point was compacted into the following summary:\n\n<summary>\n${summary}\n</summary>`);
}

function entry(summary, item = packageItem(), retainedInput = [user('kept')]) {
  return {
    type: 'compaction',
    id: 'compact-1',
    summary,
    details: { kind: KIND, item, retainedInput },
  };
}

function sse(items) {
  return [
    ...items.map(item => `data: ${JSON.stringify({ type: 'response.output_item.done', item })}`),
    `data: ${JSON.stringify({
      type: 'response.completed',
      response: { status: 'completed', output: items },
    })}`,
    'data: [DONE]',
    '',
  ].join('\n');
}

function fakeStream(result, beforeDone) {
  return {
    async *[Symbol.asyncIterator]() {
      if (beforeDone) await beforeDone();
    },
    async result() { return result; },
  };
}

let loadedExtension;

async function extensionHandlers() {
  if (!loadedExtension) loadedExtension = (async () => {
    const piPath = path.resolve(__dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js');
    const { DefaultResourceLoader, SettingsManager } = await import(pathToFileURL(piPath).href);
    const settingsManager = SettingsManager.inMemory({
      packages: [], extensions: [], skills: [], prompts: [], themes: [],
    });
    const loader = new DefaultResourceLoader({
      cwd: path.resolve(__dirname, '..'),
      agentDir: '/tmp/mou135-no-agent',
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: [path.resolve(__dirname, '../kit/pi/remoteCompaction.ts')],
    });
    await loader.reload();
    const result = loader.getExtensions();
    assert.deepEqual(result.errors, []);
    assert.equal(result.extensions.length, 1);
    return result.extensions[0];
  })();
  const extension = await loadedExtension;
  return Object.fromEntries([...extension.handlers].map(([name, handlers]) => [name, handlers[0]]));
}

async function extensionHarness(t, {
  branch = [], provider = 'openai-codex', streamResult, responseText,
} = {}) {
  const handlers = await extensionHandlers();
  const errors = [];
  const calls = [];
  t.mock.method(console, 'error', message => errors.push(message));
  t.mock.method(globalThis, 'fetch', async () => ({
      ok: true,
      status: 200,
      clone: () => ({ text: async () => responseText }),
  }));
  const ctx = {
    model: { provider, id: 'gpt-6-astra' },
    thinkingLevel: 'high',
    sessionManager: {
      getBranch: () => branch,
      getSessionId: () => 'session-1',
      buildSessionContext: () => ({ messages: [user('current')] }),
    },
    modelRegistry: {
      streamSimple(_model, context, options) {
        calls.push({ context, options });
        options.onPayload({ model: 'gpt-6-astra', input: [user('current')] });
        return fakeStream(streamResult || {
          stopReason: 'stop',
          content: [],
          usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 4 },
        }, () => options.fetch('https://example.test', {}));
      },
    },
  };
  return { handlers, ctx, errors, calls };
}

test('retained input keeps only newest user text within the Codex 64k estimate', () => {
  const remote = new CodexRemoteCompaction();
  const oldest = 'o'.repeat(240_000);
  const newest = '新'.repeat(20_000);
  const retained = remote.retainedInput([
    user(oldest),
    { role: 'assistant', content: [{ type: 'output_text', text: 'assistant-secret' }] },
    { type: 'function_call_output', output: 'tool-secret' },
    { role: 'user', content: [
      { type: 'input_text', text: newest },
      { type: 'input_image', image_url: 'data:image/png;base64,secret' },
    ] },
  ]);

  assert.equal(retained.length, 2);
  assert.equal(retained[1].content[0].text, newest);
  assert.equal(retained[1].content.length, 1);
  assert.equal(JSON.stringify(retained).includes('assistant-secret'), false);
  assert.equal(JSON.stringify(retained).includes('tool-secret'), false);
  assert.equal(JSON.stringify(retained).includes('image/png'), false);
  assert.ok(Buffer.byteLength(retained[0].content[0].text) < Buffer.byteLength(oldest));
  const estimatedTokens = retained.flatMap(item => item.content)
    .reduce((sum, block) => sum + Math.ceil(Buffer.byteLength(block.text, 'utf8') / 4), 0);
  assert.ok(estimatedTokens <= 64_000);
});

test('readable summary preserves user words for a non-Codex model', () => {
  const remote = new CodexRemoteCompaction();
  const summary = remote.readableSummary([user('第一句原话'), user('第二句原话')]);
  assert.match(summary, /只有 Codex/);
  assert.match(summary, /第一句原话/);
  assert.match(summary, /第二句原话/);
});

test('only the current branch latest compaction can provide a package', () => {
  const remote = new CodexRemoteCompaction();
  const old = entry('old', packageItem('old'));
  const latestLocal = { type: 'compaction', id: 'local', summary: 'pi summary' };
  assert.equal(remote.latestPackage([old, { type: 'message' }, latestLocal]), null);
  assert.equal(remote.latestPackage([old, { type: 'message' }]).item.encrypted_content, 'old');
  assert.equal(remote.latestPackage([{ type: 'message' }]), null);
});

test('Codex payload replaces exactly the Pi summary with retained users and the typed package', () => {
  const remote = new CodexRemoteCompaction();
  const summary = 'readable summary';
  const record = remote.latestPackage([entry(summary)]);
  const payload = { model: 'gpt-6-astra', input: [
    placeholder(summary),
    user('after'),
  ] };
  const result = remote.withPackage(payload, record);

  assert.equal(result.missingSummary, false);
  assert.deepEqual(result.payload.input, [user('kept'), packageItem(), user('after')]);
  assert.equal(JSON.stringify(result.payload).includes(summary), false);
  assert.equal(result.payload.input[1].type, 'compaction');
  assert.deepEqual(payload.input, [placeholder(summary), user('after')]);
});

test('missing Pi summary leaves the outgoing payload byte-equivalent', () => {
  const remote = new CodexRemoteCompaction();
  const record = remote.latestPackage([entry('wanted')]);
  const payload = { model: 'gpt-6-astra', input: [user('still readable')] };
  const before = JSON.stringify(payload);
  const result = remote.withPackage(payload, record);
  assert.equal(result.missingSummary, true);
  assert.equal(JSON.stringify(result.payload), before);
  assert.equal(result.payload, payload);
});

test('raw SSE accepts exactly one well-typed compaction package', () => {
  const remote = new CodexRemoteCompaction();
  assert.deepEqual(remote.packageFromResponse(sse([packageItem('one')])), packageItem('one'));
  assert.throws(() => remote.packageFromResponse(sse([])), /exactly one.*0/);
  assert.throws(() => remote.packageFromResponse(sse([{ type: 'message', role: 'assistant' }])), /exactly one.*0/);
  assert.throws(() => remote.packageFromResponse(sse([packageItem('a'), packageItem('b')])), /exactly one.*2/);
  assert.throws(() => remote.packageFromResponse(sse([
    { type: 'compaction', id: 'bad', encrypted_content: { not: 'a string' } },
  ])), /invalid compaction package/);
});

test('successful compaction returns a package, retained input and readable summary without a Pi summary request', async (t) => {
  const responseText = sse([packageItem('new')]);
  const { handlers, ctx, calls } = await extensionHarness(t, { responseText });
  const result = await handlers.session_before_compact({
    reason: 'threshold',
    signal: new AbortController().signal,
    preparation: { tokensBefore: 123 },
  }, ctx);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.transport, 'sse');
  assert.equal(calls[0].options.maxRetries, 0);
  assert.deepEqual(calls[0].options.onPayload({ input: [user('again')] }).input.at(-1), {
    type: 'compaction_trigger',
  });
  assert.equal(result.compaction.firstKeptEntryId, null);
  assert.equal(result.compaction.tokensBefore, 123);
  assert.equal(result.compaction.details.item.encrypted_content, 'new');
  assert.equal(result.compaction.details.kind, KIND);
  assert.deepEqual(result.compaction.details.retainedInput, [user('current')]);
  assert.match(result.compaction.summary, /只有 Codex/);
});

test('retained input follows Pi message provenance before provider conversion', async (t) => {
  const piPath = path.resolve(__dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js');
  const responseCandidates = [
    path.resolve(__dirname, '../desktop/node_modules/@earendil-works/pi-ai/dist/api/openai-responses-shared.js'),
    path.resolve(__dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/api/openai-responses-shared.js'),
  ];
  const responsesPath = responseCandidates.find(candidate => fs.existsSync(candidate));
  assert.ok(responsesPath, `could not find openai-responses-shared.js in ${responseCandidates.join(', ')}`);
  const { SessionManager } = await import(pathToFileURL(piPath).href);
  const { convertResponsesMessages } = await import(pathToFileURL(responsesPath).href);
  const handlers = await extensionHandlers();
  const model = {
    provider: 'openai-codex',
    id: 'gpt-6-astra',
    api: 'openai-codex-responses',
    input: ['text', 'image'],
  };
  const responseText = sse([packageItem('new')]);
  t.mock.method(globalThis, 'fetch', async () => new Response(responseText, { status: 200 }));

  const scenarios = [
    {
      name: 'Pi compaction summary',
      prepare(session) {
        session.appendCompaction('ASSISTANT_SUMMARY_AND_TOOL_OUTPUT', null, 12_000);
      },
      expected: [user('REAL_USER_WORDS')],
    },
    {
      name: 'manual bash output',
      prepare(session) {
        session.appendMessage({
          role: 'bashExecution',
          command: 'printf TOOL_OUTPUT',
          output: 'TOOL_OUTPUT_NOT_USER_WORDS',
          exitCode: 0,
          cancelled: false,
          truncated: false,
          timestamp: Date.now(),
        });
      },
      expected: [user('REAL_USER_WORDS')],
    },
    {
      name: 'previous remote package',
      prepare(session) {
        session.appendCompaction(
          'REMOTE_READABLE',
          null,
          12_000,
          entry('REMOTE_READABLE', packageItem('old'), [user('PREVIOUS_USER_WORDS')]).details,
          true,
        );
      },
      expected: [user('PREVIOUS_USER_WORDS'), user('REAL_USER_WORDS')],
    },
    {
      name: 'string user content',
      appendUser(session) {
        session.appendMessage({
          role: 'user',
          content: 'REAL_USER_WORDS',
          timestamp: Date.now(),
        });
      },
      expected: [user('REAL_USER_WORDS')],
    },
    {
      name: 'context-edited string user content',
      appendUser(session) {
        const id = session.appendMessage({
          role: 'user',
          content: [{ type: 'text', text: 'before edit' }],
          timestamp: Date.now(),
        });
        session.appendContextEdit(id, { content: 'REAL_USER_WORDS' });
      },
      expected: [user('REAL_USER_WORDS')],
    },
  ];

  for (const scenario of scenarios) {
    const session = SessionManager.inMemory(path.resolve(__dirname, '..'));
    if (scenario.prepare) scenario.prepare(session);
    if (scenario.appendUser) scenario.appendUser(session);
    else {
      session.appendMessage({
        role: 'user',
        content: [{ type: 'text', text: 'REAL_USER_WORDS' }],
        timestamp: Date.now(),
      });
    }
    const ctx = {
      model,
      thinkingLevel: 'high',
      sessionManager: session,
      modelRegistry: {
        streamSimple(_model, context, options) {
          const payload = {
            input: convertResponsesMessages(model, context, ['openai-codex'], { includeSystemPrompt: false }),
          };
          return fakeStream({
            stopReason: 'stop',
            content: [],
            usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 4 },
          }, async () => {
            options.onPayload(payload);
            await options.fetch('https://example.test', {});
          });
        },
      },
    };

    const result = await handlers.session_before_compact({
      reason: 'threshold',
      signal: new AbortController().signal,
      preparation: { tokensBefore: 12_000 },
    }, ctx);

    assert.deepEqual(result.compaction.details.retainedInput, scenario.expected, scenario.name);
  }
});

test('package transport changes only Codex requests that have a package and adds no retry path', async (t) => {
  const summary = 'readable';
  const branch = [entry(summary)];
  const codex = await extensionHarness(t, { branch });
  const payload = { input: [placeholder(summary), user('after')] };
  const replaced = codex.handlers.before_provider_request({ payload }, codex.ctx);
  assert.deepEqual(replaced.input, [user('kept'), packageItem(), user('after')]);
  assert.equal(codex.handlers.after_provider_response, undefined);
  assert.equal(codex.calls.length, 0);

  const otherCtx = { ...codex.ctx, model: { provider: 'kimi-coding', id: 'k3' } };
  assert.equal(codex.handlers.before_provider_request({ payload }, otherCtx), undefined);
  assert.equal(JSON.stringify(payload), JSON.stringify({ input: [placeholder(summary), user('after')] }));

  const noneCtx = {
    ...codex.ctx,
    sessionManager: { ...codex.ctx.sessionManager, getBranch: () => [] },
  };
  assert.equal(codex.handlers.before_provider_request({ payload }, noneCtx), undefined);
});

test('a missing summary sends the readable payload and emits the required warning', async (t) => {
  const branch = [entry('missing')];
  const harness = await extensionHarness(t, { branch });
  const payload = { input: [user('still readable')] };
  assert.equal(harness.handlers.before_provider_request({ payload }, harness.ctx), undefined);
  assert.deepEqual(harness.errors, ['压缩包这次没带上']);
});

test('manual and threshold failures cancel without falling back and keep the raw reason visible', async (t) => {
  const harness = await extensionHarness(t, {
    responseText: sse([]),
    streamResult: { stopReason: 'error', errorMessage: 'HTTP 503 raw-upstream' },
  });
  for (const reason of ['manual', 'threshold']) {
    const result = await harness.handlers.session_before_compact({
      reason,
      signal: new AbortController().signal,
      preparation: { tokensBefore: 10 },
    }, harness.ctx);
    assert.deepEqual(result, { cancel: true });
    const error = harness.errors.at(-1);
    assert.match(error, /HTTP 503 raw-upstream/);
    assert.doesNotMatch(error, /回退到 pi/);
  }
  assert.equal(harness.errors.length, 2);
});

test('overflow failure falls through to Pi and explains the loss boundary', async (t) => {
  const harness = await extensionHarness(t, {
    responseText: sse([]),
    streamResult: { stopReason: 'error', errorMessage: 'network broke' },
  });
  const result = await harness.handlers.session_before_compact({
    reason: 'overflow',
    signal: new AbortController().signal,
    preparation: { tokensBefore: 10 },
  }, harness.ctx);
  assert.equal(result, undefined);
  assert.equal(harness.errors.length, 1);
  assert.match(harness.errors[0], /network broke/);
  assert.match(harness.errors[0], /回退到 pi 自己的压缩/);
  assert.match(harness.errors[0], /只带回了用户原话/);
});

test('a non-Codex model does not compact or alter provider payloads', async (t) => {
  const harness = await extensionHarness(t, { provider: 'kimi-coding' });
  const result = await harness.handlers.session_before_compact({
    reason: 'manual',
    signal: new AbortController().signal,
    preparation: { tokensBefore: 10 },
  }, harness.ctx);
  assert.equal(result, undefined);
  assert.equal(harness.calls.length, 0);
  const payload = { input: [user('unchanged')] };
  assert.equal(harness.handlers.before_provider_request({ payload }, harness.ctx), undefined);
  assert.equal(JSON.stringify(payload), JSON.stringify({ input: [user('unchanged')] }));
});
