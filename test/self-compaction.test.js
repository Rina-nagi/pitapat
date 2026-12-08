const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const SelfCompaction = require('../kit/core/self-compaction/SelfCompaction');
const SelfCompactionPrewrite = require('../kit/core/self-compaction/SelfCompactionPrewrite');

function fixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-self-compaction-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'compact');
  const skillPath = path.join(root, 'skill.md');
  const reminderPath = path.join(root, 'reminder.md');
  const locationPath = path.join(root, 'location.md');
  const fallbackPath = path.join(root, 'fallback.md');
  const sessionFile = path.join(root, 'session.jsonl');
  const detailsPath = path.join(root, 'details.md');
  const openingHandoffFile = path.join(root, 'opening.md');
  if (overrides.detailsBody) fs.writeFileSync(detailsPath, overrides.detailsBody);
  fs.writeFileSync(skillPath, '---\nname: test\ndescription: fixture\n---\nSKILL-BODY\n');
  fs.writeFileSync(reminderPath,
    'APP-REMINDER: 直接回在这里：不用调工具、不用写文件，回完就结束。\nignored\n');
  fs.writeFileSync(locationPath, 'FULL {{file}} PREVIOUS {{previous}} SESSION {{sessionFile}}\n');
  fs.writeFileSync(fallbackPath, 'FALLBACK {{full}}\nFALLBACK-LINE-2\n');
  fs.writeFileSync(sessionFile, '{}\n');
  let current = 100_000;
  const { detailsBody, ...options } = overrides;
  const subject = new SelfCompaction({
    directory, skillPath, reminderPath, locationPath, fallbackPath, openingHandoffFile,
    ...(detailsBody ? { detailsPath } : {}),
    now: () => current,
    ...options,
  });
  return {
    root, directory, skillPath, detailsPath, reminderPath, locationPath, fallbackPath,
    sessionFile, openingHandoffFile, subject,
    model: {
      id: 'model-a',
      api: 'openai-codex-responses',
      contextWindow: 100_000,
      maxTokens: 100_000,
    },
    systemPrompt: 'SYSTEM PROMPT',
    tools: [{ name: 'read', description: 'Read files', parameters: { type: 'object' } }],
    messages: [{ role: 'system', content: 'SYSTEM' }],
    preparation: { firstKeptEntryId: 'kept', tokensBefore: 20_000 },
    setNow(value) { current = value; },
  };
}

function response(text, overrides = {}) {
  return {
    content: [{ type: 'text', text }],
    usage: { totalTokens: 42 },
    ...overrides,
  };
}

function validText(marker = 'AGENT-WRITTEN') {
  return `${marker}\n\n## 手上的事·详情\nDETAIL-ONLY\n`;
}

function compact(state, complete, overrides = {}) {
  return state.subject.onBeforeCompact({
    reason: 'threshold',
    preparation: state.preparation,
    branchEntries: [],
    contextMessages: state.messages,
    model: state.model,
    sessionId: 'session-a',
    signal: new AbortController().signal,
    sessionFile: state.sessionFile,
    complete,
    systemPrompt: state.systemPrompt,
    tools: state.tools,
    ...overrides,
  });
}

function makePrewrite(state, logs) {
  return new SelfCompactionPrewrite({
    policy: state.subject,
    shouldCompact: () => true,
    estimateTokens: () => 1,
    defaultSettings: { enabled: true, reserveTokens: 16_384 },
    log: message => logs.push(message),
  });
}

function prewriteStartArgs(state, branchEntries, marker = 'PREWRITTEN', overrides = {}) {
  return {
    contextTokens: 70_000,
    contextWindow: 100_000,
    branchEntries,
    sessionId: 'session-a',
    sessionFile: state.sessionFile,
    contextMessages: state.messages,
    systemPrompt: state.systemPrompt,
    tools: state.tools,
    model: state.model,
    complete: async () => response(validText(marker)),
    ...overrides,
  };
}

function prewriteConsumeArgs(state, branchEntries, projectionEntries) {
  return {
    reason: 'threshold',
    preparation: { firstKeptEntryId: 'kept', tokensBefore: 70_000 },
    branchEntries,
    sessionId: 'session-a',
    sessionFile: state.sessionFile,
    model: state.model,
    projection: {
      entries: projectionEntries,
      messages: [{ role: 'system', content: 'system' }],
    },
  };
}

async function loadExtension(state, overrides = {}) {
  const piPath = path.resolve(__dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js');
  const piModule = await import(pathToFileURL(piPath).href);
  const loader = new piModule.DefaultResourceLoader({
    cwd: state.root,
    agentDir: path.join(state.root, 'agent'),
    settingsManager: piModule.SettingsManager.inMemory({
      packages: [], extensions: [], skills: [], prompts: [], themes: [],
    }),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalExtensionPaths: [path.resolve(__dirname, '../kit/pi/selfCompaction.ts')],
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 1);
  const handlers = Object.fromEntries(
    [...loaded.extensions[0].handlers].map(([name, values]) => [name, values[0]]),
  );
  loaded.runtime.flagValues.set('mousecrew-self-compaction', JSON.stringify({
    directory: state.directory,
    skillPath: state.skillPath,
    reminderPath: state.reminderPath,
    locationPath: state.locationPath,
    fallbackPath: state.fallbackPath,
    openingHandoffFile: state.openingHandoffFile,
    ...overrides,
  }));
  loaded.runtime.getActiveTools = () => [];
  loaded.runtime.getAllTools = () => [];
  return { handlers };
}

test('the compaction request keeps the current context and appends the exact prompt', async t => {
  const state = fixture(t);
  const calls = [];
  const result = await compact(state, async (request, options) => {
    calls.push({ request, options });
    return response(validText());
  });

  assert.ok(result.compaction);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].request.systemPrompt, state.systemPrompt);
  assert.deepEqual(calls[0].request.tools, state.tools);
  assert.deepEqual(calls[0].request.messages.slice(0, -1), []);
  assert.equal(calls[0].request.messages.at(-1).role, 'user');
  assert.equal(calls[0].request.messages.at(-1).content,
    'APP-REMINDER: 直接回在这里：不用调工具、不用写文件，回完就结束。\n\nSKILL-BODY\n');
  assert.equal(calls[0].options.sessionId, 'session-a');
  assert.equal(calls[0].options.maxTokens, SelfCompaction.RESPONSE_RESERVE_TOKENS);
  assert.equal(calls[0].options.reasoningEffort, 'none');
  assert.equal(result.compaction.firstKeptEntryId, 'kept');
});

test('OpenAI Responses compaction uses the lowest supported reasoning only for OAuth', async t => {
  for (const [authType, expected] of [['oauth', 'low'], [null, undefined]]) {
    await t.test(authType || 'api key', async child => {
      const state = fixture(child);
      state.model = {
        ...state.model,
        provider: 'openai',
        api: 'openai-responses',
        reasoning: true,
        thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high' },
      };
      const calls = [];
      await compact(state, async (_request, options) => {
        calls.push(options);
        return response(validText());
      }, { authType });
      assert.equal(calls[0].reasoningEffort, expected);
    });
  }
});

test('OpenAI Responses prewrite carries the same OAuth-only reasoning choice', async t => {
  for (const [authType, expected] of [['oauth', 'low'], [null, undefined]]) {
    await t.test(authType || 'api key', async child => {
      const state = fixture(child);
      state.model = {
        ...state.model,
        provider: 'openai',
        api: 'openai-responses',
        reasoning: true,
        thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high' },
      };
      const prewrite = makePrewrite(state, []);
      const calls = [];
      await prewrite.start(prewriteStartArgs(
        state,
        [{ type: 'message', id: 'leaf', message: { role: 'assistant', stopReason: 'stop' } }],
        authType || 'api-key',
        {
          authType,
          complete: async (_request, options) => {
            calls.push(options);
            return response(validText());
          },
        },
      ));
      assert.equal(calls[0].reasoningEffort, expected);
    });
  }
});

test('a Pi threshold trigger gets the remaining response budget instead of a second reserve', async t => {
  const state = fixture(t);
  const instructionTokens = Math.ceil(state.subject.instruction().length / 4);
  const tokensBefore = state.model.contextWindow
    - SelfCompaction.RESPONSE_RESERVE_TOKENS - instructionTokens;
  state.preparation = { firstKeptEntryId: 'threshold-kept', tokensBefore };
  let call;
  const result = await compact(state, async (request, options) => {
    call = { request, options };
    return response(validText('THRESHOLD-ONLY'));
  });

  assert.ok(result.compaction);
  assert.equal(tokensBefore + instructionTokens + SelfCompaction.RESPONSE_RESERVE_TOKENS,
    state.model.contextWindow);
  assert.equal(call.options.maxTokens, SelfCompaction.RESPONSE_RESERVE_TOKENS);
  assert.ok(tokensBefore + instructionTokens + call.options.maxTokens <= state.model.contextWindow);
  assert.equal(result.compaction.firstKeptEntryId, 'threshold-kept');
});

test('response budget uses a small positive model limit as its minimum usable budget', t => {
  const subject = fixture(t).subject;
  const budget = (tokensBefore, contextWindow, modelMaxTokens) => subject.responseBudget({
    tokensBefore,
    contextWindow,
    instruction: '',
    modelMaxTokens,
  });

  assert.equal(budget(200_000, 262_144, 8_192), 8_192);
  assert.equal(budget(226_982, 262_144, 8_192), 8_192);
  assert.equal(budget(254_144, 262_144, 8_192), null);
  assert.equal(budget(90_001, 100_000, 100_000), null);
  assert.equal(budget(90_000, 100_000, 100_000), 10_000);
  assert.equal(budget(20_000, 100_000, 0), null);
  assert.equal(budget(20_000, 100_000, -1), null);
  assert.equal(budget(20_000, 100_000, undefined), 10_000);
});

test('an 8192-token model can write a compaction block and still rejects truncation', async t => {
  for (const [name, completion, expectedReason] of [
    ['valid block', response(validText('LOW-LIMIT')), null],
    ['truncated block', response(validText('TOO-LONG'), { stopReason: 'length' }), 'truncated'],
  ]) {
    await t.test(name, async () => {
      const state = fixture(t);
      state.model = { ...state.model, contextWindow: 262_144, maxTokens: 8_192 };
      state.preparation = { firstKeptEntryId: 'kept', tokensBefore: 200_000 };
      const calls = [];
      const result = await compact(state, async (_request, options) => {
        calls.push(options);
        return completion;
      });

      assert.equal(calls.length, 1);
      assert.equal(calls[0].maxTokens, 8_192);
      if (expectedReason) {
        assert.equal(result.compaction, undefined);
        assert.equal(result.reason, expectedReason);
      } else {
        assert.ok(result.compaction);
      }
    });
  }
});

test('each invalid response is retried three times and then returns to Pi', async t => {
  const cases = [
    ['empty', { content: [] }, 'empty_response'],
    ['tool call', { content: [{ type: 'toolCall', name: 'write', arguments: {} }] }, 'non_text_response'],
    ['missing details', response('SUMMARY WITHOUT THE DETAILS SECTION'), 'missing_details'],
  ];
  for (const [name, invalid, reason] of cases) {
    const state = fixture(t);
    let calls = 0;
    const result = await compact(state, async () => {
      calls += 1;
      return invalid;
    });
    assert.equal(calls, SelfCompaction.MAX_ATTEMPTS, name);
    assert.equal(result.compaction, undefined, name);
    assert.equal(result.reason, reason, name);
    assert.deepEqual(fs.readdirSync(state.directory), [], name);
  }
});

test('upstream failures and truncated responses return to Pi without retrying or writing', async t => {
  const cases = [
    ['upstream failure', { content: [], stopReason: 'error' }, 'request_failed'],
    ['truncated before details', response('SUMMARY ONLY', { stopReason: 'length' }), 'truncated'],
    ['truncated after details heading', response(
      'SUMMARY\n\n## 手上的事·详情\nPARTIAL',
      { stopReason: 'length' },
    ), 'truncated'],
  ];
  for (const [name, invalid, reason] of cases) {
    const state = fixture(t);
    let calls = 0;
    const result = await compact(state, async () => {
      calls += 1;
      return invalid;
    });
    assert.equal(calls, 1, name);
    assert.equal(result.compaction, undefined, name);
    assert.equal(result.reason, reason, name);
    assert.equal(result.cancel, undefined, name);
    assert.deepEqual(fs.readdirSync(state.directory), [], name);
  }
});

test('a valid response is written once and returns the native cut point and summary', async t => {
  const state = fixture(t);
  const previous = path.join(state.root, 'previous.md');
  const result = await compact(state, async () => response(validText('SUMMARY')) , {
    branchEntries: [{
      type: 'compaction', details: { mousecrewSelfCompaction: { file: previous } },
    }],
  });

  const file = result.compaction.details.mousecrewSelfCompaction.file;
  assert.equal(fs.readFileSync(file, 'utf8'), validText('SUMMARY'));
  assert.equal(result.compaction.summary,
    `SUMMARY\n\nFULL ${file} PREVIOUS ${previous} SESSION ${state.sessionFile}\nFALLBACK ${file}\nFALLBACK-LINE-2`);
  assert.equal(result.compaction.firstKeptEntryId, state.preparation.firstKeptEntryId);
  assert.deepEqual(result.compaction.usage, { totalTokens: 42 });
  assert.equal(result.compaction.details.mousecrewSelfCompaction.note, '这一次用的是小机自己写的');
});

test('overflow and an oversized request do not call the model', async t => {
  for (const overrides of [
    { reason: 'overflow' },
    { preparation: { firstKeptEntryId: 'kept', tokensBefore: 100_000 } },
  ]) {
    const state = fixture(t);
    let calls = 0;
    const result = await compact(state, async () => {
      calls += 1;
      return response(validText());
    }, overrides);
    assert.equal(calls, 0);
    assert.equal(result.compaction, undefined);
    assert.equal(result.reason, overrides.reason || 'request_too_large');
  }
});

test('overflow and an oversized request use the prepared reduced context before native fallback', async t => {
  const state = fixture(t);
  const oldUser = { role: 'user', content: 'old user message' };
  const oldAssistant = { role: 'assistant', content: [{ type: 'text', text: 'old assistant message' }] };
  const recent = { role: 'user', content: 'recent message' };
  state.messages = [{ role: 'system', content: 'SYSTEM' }, oldUser, oldAssistant, recent];
  state.preparation = {
    firstKeptEntryId: 'reduced-kept',
    tokensBefore: state.model.contextWindow,
    messagesToSummarize: [oldUser, oldAssistant],
    turnPrefixMessages: [],
  };
  const reduced = [
    state.messages[0],
    { role: 'user', content: '<conversation>\\n[User]: old user message\\n\\n[Assistant]: old assistant message\\n</conversation>' },
    recent,
  ];
  for (const reason of ['threshold', 'overflow']) {
    const calls = [];
    const result = await compact(state, async (request, options) => {
      calls.push({ request, options });
      return response('REDUCED SUMMARY\n\n## 手上的事·详情\nDETAIL');
    }, {
      reason,
      reducedContextMessages: reduced,
      reducedContextTokens: 2_000,
    });
    assert.equal(calls.length, 1, reason);
    assert.deepEqual(calls[0].request.messages.slice(0, -1), reduced.slice(1), reason);
    assert.equal(calls[0].request.systemPrompt, state.systemPrompt, reason);
    assert.deepEqual(calls[0].request.tools, state.tools, reason);
    assert.equal(result.compaction.firstKeptEntryId, 'reduced-kept', reason);
    assert.equal(result.compaction.tokensBefore, state.preparation.tokensBefore, reason);
    assert.deepEqual(result.notice, { phase: 'fallback', reason: 'request_shrunk' }, reason);
  }
});

test('a failed full request retries the reduced context before native fallback', async t => {
  const cases = [
    ['request failure', async () => { throw new Error('full request failed'); }],
    ['truncated response', async () => response('FULL', { stopReason: 'length' })],
    ['three invalid responses', (() => {
      let calls = 0;
      return async () => {
        calls += 1;
        return calls <= SelfCompaction.MAX_ATTEMPTS
          ? response('NOT A COMPACTION BLOCK')
          : response(validText('REDUCED'));
      };
    })()],
  ];
  for (const [name, fullResponse] of cases) {
    const state = fixture(t);
    const reduced = [{ role: 'user', content: 'REDUCED' }];
    const calls = [];
    const result = await compact(state, async (request, options) => {
      const isReduced = request.messages.some(message => message.content === 'REDUCED');
      calls.push({ isReduced, options });
      if (isReduced) return response(validText('REDUCED'));
      return fullResponse();
    }, {
      reducedContextMessages: reduced,
      reducedContextTokens: 2_000,
    });
    assert.equal(result.compaction !== undefined, true, name);
    assert.equal(calls[0].isReduced, false, name);
    assert.equal(calls.at(-1).isReduced, true, name);
    assert.deepEqual(result.notice, { phase: 'fallback', reason: 'request_shrunk' }, name);
    assert.match(result.fallbackLog, /^完整写块 (request_failed|truncated|missing_details)；缩小写块 成功$/, name);
  }
});

test('a failed full request gives the reduced request the normal retry budget', async t => {
  const state = fixture(t);
  const calls = [];
  let reducedAttempts = 0;
  const result = await compact(state, async (request) => {
    const isReduced = request.messages.some(message => message.content === 'REDUCED');
    calls.push(isReduced);
    if (!isReduced) throw new Error('full request failed');
    reducedAttempts += 1;
    return reducedAttempts === 1
      ? response('REDUCED WITHOUT DETAILS')
      : response(validText('REDUCED AFTER RETRY'));
  }, {
    reducedContextMessages: [{ role: 'user', content: 'REDUCED' }],
    reducedContextTokens: 2_000,
  });

  assert.ok(result.compaction);
  assert.deepEqual(calls, [false, true, true]);
  assert.deepEqual(result.notice, { phase: 'fallback', reason: 'request_shrunk' });
  assert.equal(result.fallbackLog, '完整写块 request_failed；缩小写块 成功');
});

test('a failed reduced request logs both failure reasons before native fallback', async t => {
  const state = fixture(t);
  const calls = [];
  const result = await compact(state, async (request) => {
    const isReduced = request.messages.some(message => message.content === 'REDUCED');
    calls.push(isReduced);
    return response(isReduced ? 'REDUCED WITHOUT DETAILS' : 'FULL WITHOUT DETAILS');
  }, {
    reducedContextMessages: [{ role: 'user', content: 'REDUCED' }],
    reducedContextTokens: 2_000,
  });

  assert.equal(result.compaction, undefined);
  assert.deepEqual(calls, [false, false, false, true, true, true]);
  assert.equal(result.reason, 'missing_details');
  assert.equal(result.fallbackLog, '完整写块 missing_details；缩小写块 missing_details；交回 pi');
});

test('a prewrite reuses the shared request, waits at the boundary, and writes only when consumed', async t => {
  const state = fixture(t);
  const logs = [];
  let clock = 100_100;
  const prewrite = new SelfCompactionPrewrite({
    policy: state.subject,
    shouldCompact: (tokens, window, settings) => settings.enabled && tokens > window - settings.reserveTokens,
    estimateTokens: message => Math.ceil((message.summary || message.content || '').length / 4),
    defaultSettings: { enabled: true, reserveTokens: 16_384 },
    now: () => clock,
    log: message => logs.push(message),
  });
  const branchEntries = [{ id: 'written-leaf', type: 'message' }, { id: 'after-write', type: 'message' }];
  const projection = {
    entries: [{ sourceEntry: branchEntries[0], messages: [{ role: 'user', content: 'old' }] },
      { sourceEntry: branchEntries[1], messages: [{ role: 'user', content: 'new' }] }],
    messages: [{ role: 'system', content: 'system' }],
  };
  let resolve;
  const calls = [];
  const started = prewrite.start({
    contextTokens: 70_000,
    contextWindow: 100_000,
    branchEntries,
    sessionId: 'session-a',
    sessionFile: state.sessionFile,
    contextMessages: state.messages,
    systemPrompt: state.systemPrompt,
    tools: state.tools,
    model: state.model,
    complete: async (request, options) => {
      calls.push({ request, options });
      await new Promise(done => { resolve = done; });
      return response(validText('PREWRITTEN'));
    },
  });
  assert.ok(started);
  assert.equal(prewrite.start({
    contextTokens: 70_000,
    contextWindow: 100_000,
    branchEntries,
    sessionId: 'session-a',
    sessionFile: state.sessionFile,
    contextMessages: state.messages,
    systemPrompt: state.systemPrompt,
    tools: state.tools,
    model: state.model,
    complete: async () => response(validText('SECOND')),
  }), started);
  assert.equal(calls.length, 1);
  assert.equal(fs.existsSync(state.directory), false);
  clock = 100_200;
  const consuming = prewrite.consume({
    reason: 'threshold',
    preparation: { firstKeptEntryId: 'pi-kept', tokensBefore: 70_000 },
    branchEntries: [{ id: 'pi-kept', type: 'message' }, ...branchEntries],
    sessionId: 'session-a',
    sessionFile: state.sessionFile,
    model: state.model,
    projection: {
      entries: [{ sourceEntry: { id: 'pi-kept' }, messages: [{ role: 'user', content: 'kept' }] }, ...projection.entries],
      messages: projection.messages,
    },
  });
  clock = 100_350;
  resolve();
  const result = await consuming;
  assert.ok(result.compaction);
  assert.equal(result.compaction.firstKeptEntryId, 'pi-kept');
  assert.equal(result.compaction.details.mousecrewSelfCompaction.prewritten, true);
  assert.equal(fs.readdirSync(state.directory).length, 1);
  assert.ok(logs.some(line => line.includes('预写等待')));
  assert.ok(logs.some(line => line.includes('预写用上：branch=after-write waitMs=150')));
});

test('an 8192-token model can finish a prewrite and invalidates a truncated one', async t => {
  for (const [name, completion, expectedLog] of [
    ['valid block', response(validText('LOW-LIMIT-PREWRITE')), '小机预写写成：branch=leaf'],
    ['truncated block', response(validText('TOO-LONG'), { stopReason: 'length' }), '写块失败:truncated'],
  ]) {
    await t.test(name, async () => {
      const state = fixture(t);
      state.model = { ...state.model, contextWindow: 262_144, maxTokens: 8_192 };
      const logs = [];
      const prewrite = makePrewrite(state, logs);
      const calls = [];
      const started = prewrite.start(prewriteStartArgs(
        state,
        [{ type: 'message', id: 'leaf', message: { role: 'assistant', stopReason: 'stop' } }],
        name,
        {
          contextTokens: 226_982,
          contextWindow: 262_144,
          complete: async (_request, options) => {
            calls.push(options);
            return completion;
          },
        },
      ));

      assert.ok(started);
      await started;
      assert.equal(calls.length, 1);
      assert.equal(calls[0].maxTokens, 8_192);
      assert.ok(logs.some(line => line.includes(expectedLog)));
    });
  }
});

test('a failed or aborted assistant branch leaf does not start a prewrite, but a successful retry does', async t => {
  for (const stopReason of ['error', 'aborted']) {
    await t.test(stopReason, async () => {
      const state = fixture(t);
      const logs = [];
      const prewrite = makePrewrite(state, logs);
      const failed = {
        type: 'message',
        id: `failed-${stopReason}`,
        parentId: 'user-turn',
        message: { role: 'assistant', stopReason },
      };

      assert.equal(prewrite.start(prewriteStartArgs(state, [failed])), null);
      assert.equal(prewrite.record, null);
      assert.equal(logs.some(line => line.includes('小机预写开始')), false);

      const successful = {
        type: 'message',
        id: `successful-${stopReason}`,
        parentId: failed.id,
        message: { role: 'assistant', stopReason: 'stop' },
      };
      const started = prewrite.start(prewriteStartArgs(state, [failed, successful], stopReason));
      assert.ok(started);
      await started;
      assert.ok(logs.some(line => line.includes(`小机预写开始：branch=${successful.id}`)));
    });
  }
});

test('a context edit after the prewritten leaf invalidates only targets inside the prewritten block', async t => {
  const before = {
    type: 'message',
    id: 'before-leaf',
    parentId: null,
    message: { role: 'user', stopReason: 'stop' },
  };
  const leaf = {
    type: 'message',
    id: 'written-leaf',
    parentId: before.id,
    message: { role: 'assistant', stopReason: 'stop' },
  };
  const kept = {
    type: 'message',
    id: 'kept',
    parentId: leaf.id,
    message: { role: 'user', stopReason: 'stop' },
  };
  const failedAfter = {
    type: 'message',
    id: 'failed-after-leaf',
    parentId: kept.id,
    message: { role: 'assistant', stopReason: 'error' },
  };
  const projectionEntries = [
    { sourceEntry: kept, messages: [{ role: 'user', content: 'kept after prewrite' }] },
  ];

  await t.test('a target after the leaf keeps the candidate usable', async () => {
    const state = fixture(t);
    const logs = [];
    const prewrite = makePrewrite(state, logs);
    await prewrite.start(prewriteStartArgs(state, [before, leaf], 'AFTER-LEAF'));
    const edit = {
      type: 'context_edit',
      id: 'omit-failed-after-leaf',
      parentId: failedAfter.id,
      targetId: failedAfter.id,
      replacement: null,
    };
    const result = await prewrite.consume(prewriteConsumeArgs(
      state,
      [before, leaf, kept, failedAfter, edit],
      projectionEntries,
    ));

    assert.ok(result.compaction);
    assert.ok(logs.some(line => line.includes('小机预写用上：branch=written-leaf')));
    assert.equal(logs.some(line => line.includes('预写作废：写成后上下文已改')), false);
  });

  for (const [name, targetId] of [
    ['the leaf', leaf.id],
    ['an entry before the leaf', before.id],
    ['an unknown entry', 'missing-target'],
  ]) {
    await t.test(`a target at ${name} invalidates the candidate`, async () => {
      const state = fixture(t);
      const logs = [];
      const prewrite = makePrewrite(state, logs);
      await prewrite.start(prewriteStartArgs(state, [before, leaf], targetId));
      const edit = {
        type: 'context_edit',
        id: `edit-${targetId}`,
        parentId: kept.id,
        targetId,
        replacement: null,
      };
      const result = await prewrite.consume(prewriteConsumeArgs(
        state,
        [before, leaf, kept, edit],
        projectionEntries,
      ));

      assert.equal(result.compaction, undefined);
      assert.equal(result.reason, 'prewrite_invalidated');
      assert.equal(result.detail, '写成后上下文已改');
      assert.ok(logs.some(line => line.includes('预写作废：写成后上下文已改')));
    });
  }
});

test('a prewrite is invalidated by a branch change without leaving a compact file', async t => {
  const state = fixture(t);
  const logs = [];
  const prewrite = new SelfCompactionPrewrite({
    policy: state.subject,
    shouldCompact: () => true,
    estimateTokens: () => 1,
    defaultSettings: { enabled: true, reserveTokens: 16_384 },
    log: message => logs.push(message),
  });
  await prewrite.start({
    contextTokens: 70_000,
    contextWindow: 100_000,
    branchEntries: [{ id: 'old-leaf', type: 'message' }],
    sessionId: 'session-a',
    sessionFile: state.sessionFile,
    contextMessages: state.messages,
    systemPrompt: state.systemPrompt,
    tools: state.tools,
    model: state.model,
    complete: async () => response(validText('STALE')),
  });
  const result = await prewrite.consume({
    reason: 'threshold',
    preparation: { firstKeptEntryId: 'kept', tokensBefore: 70_000 },
    branchEntries: [{ id: 'new-leaf', type: 'message' }, { id: 'kept', type: 'message' }],
    sessionId: 'session-a',
    sessionFile: state.sessionFile,
    model: state.model,
    projection: { entries: [], messages: [] },
  });
  assert.equal(result.compaction, undefined);
  assert.equal(fs.existsSync(state.directory), false);
  assert.ok(logs.some(message => message.includes('预写作废：分支已改变')));
});

test('cancelling while a prewrite is awaited preserves the late candidate for the next compaction', async t => {
  const state = fixture(t);
  const prewrite = new SelfCompactionPrewrite({
    policy: state.subject,
    shouldCompact: () => true,
    estimateTokens: () => 1,
    defaultSettings: { enabled: true, reserveTokens: 16_384 },
    log() {},
  });
  let release;
  const started = prewrite.start({
    contextTokens: 70_000,
    contextWindow: 100_000,
    branchEntries: [{ id: 'written-leaf', type: 'message' }],
    sessionId: 'session-a',
    sessionFile: state.sessionFile,
    contextMessages: state.messages,
    systemPrompt: state.systemPrompt,
    tools: state.tools,
    model: state.model,
    complete: async () => new Promise(resolve => {
      release = () => resolve(response(validText('LATE')));
    }),
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof release, 'function');
  const controller = new AbortController();
  const consuming = prewrite.consume({
    reason: 'threshold',
    preparation: { firstKeptEntryId: 'pi-kept', tokensBefore: 70_000 },
    branchEntries: [{ id: 'pi-kept', type: 'message' }, { id: 'written-leaf', type: 'message' }],
    sessionId: 'session-a',
    sessionFile: state.sessionFile,
    model: state.model,
    projection: {
      entries: [{ sourceEntry: { id: 'pi-kept' }, messages: [{ role: 'user', content: 'kept' }] }],
      messages: [{ role: 'system', content: 'system' }],
    },
    signal: controller.signal,
  });
  controller.abort();
  const result = await consuming;
  assert.equal(result.cancel, true);
  assert.equal(result.compaction, undefined);
  assert.equal(fs.existsSync(state.directory), false);
  release();
  await started;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fs.existsSync(state.directory), false);

  const reused = await prewrite.consume({
    reason: 'threshold',
    preparation: { firstKeptEntryId: 'pi-kept', tokensBefore: 70_000 },
    branchEntries: [{ id: 'pi-kept', type: 'message' }, { id: 'written-leaf', type: 'message' }],
    sessionId: 'session-a',
    sessionFile: state.sessionFile,
    model: state.model,
    projection: {
      entries: [{ sourceEntry: { id: 'pi-kept' }, messages: [{ role: 'user', content: 'kept' }] }],
      messages: [{ role: 'system', content: 'system' }],
    },
  });
  assert.ok(reused.compaction);
  assert.equal(fs.readdirSync(state.directory).length, 1);
});

test('cancelling with a held prewrite preserves the candidate for the next compaction', async t => {
  const state = fixture(t);
  const prewrite = new SelfCompactionPrewrite({
    policy: state.subject,
    shouldCompact: () => true,
    estimateTokens: () => 1,
    defaultSettings: { enabled: true, reserveTokens: 16_384 },
    log() {},
  });
  await prewrite.start({
    contextTokens: 70_000,
    contextWindow: 100_000,
    branchEntries: [{ id: 'written-leaf', type: 'message' }],
    sessionId: 'session-a',
    sessionFile: state.sessionFile,
    contextMessages: state.messages,
    systemPrompt: state.systemPrompt,
    tools: state.tools,
    model: state.model,
    complete: async () => response(validText('HELD')),
  });
  const controller = new AbortController();
  controller.abort();
  const cancelled = await prewrite.consume({
    reason: 'threshold',
    preparation: { firstKeptEntryId: 'pi-kept', tokensBefore: 70_000 },
    branchEntries: [{ id: 'pi-kept', type: 'message' }, { id: 'written-leaf', type: 'message' }],
    sessionId: 'session-a',
    sessionFile: state.sessionFile,
    model: state.model,
    projection: {
      entries: [{ sourceEntry: { id: 'pi-kept' }, messages: [{ role: 'user', content: 'kept' }] }],
      messages: [{ role: 'system', content: 'system' }],
    },
    signal: controller.signal,
  });
  assert.equal(cancelled.cancel, true);
  assert.equal(fs.existsSync(state.directory), false);

  const reused = await prewrite.consume({
    reason: 'threshold',
    preparation: { firstKeptEntryId: 'pi-kept', tokensBefore: 70_000 },
    branchEntries: [{ id: 'pi-kept', type: 'message' }, { id: 'written-leaf', type: 'message' }],
    sessionId: 'session-a',
    sessionFile: state.sessionFile,
    model: state.model,
    projection: {
      entries: [{ sourceEntry: { id: 'pi-kept' }, messages: [{ role: 'user', content: 'kept' }] }],
      messages: [{ role: 'system', content: 'system' }],
    },
  });
  assert.ok(reused.compaction);
  assert.equal(fs.readdirSync(state.directory).length, 1);
});

test('manual compaction invalidates a pending prewrite without waiting for it', async t => {
  const state = fixture(t);
  const prewrite = new SelfCompactionPrewrite({
    policy: state.subject,
    shouldCompact: () => true,
    estimateTokens: () => 1,
    defaultSettings: { enabled: true, reserveTokens: 16_384 },
    log() {},
  });
  let release;
  let prewriteSignal;
  const started = prewrite.start({
    contextTokens: 70_000,
    contextWindow: 100_000,
    branchEntries: [{ id: 'written-leaf', type: 'message' }],
    sessionId: 'session-a',
    sessionFile: state.sessionFile,
    contextMessages: state.messages,
    systemPrompt: state.systemPrompt,
    tools: state.tools,
    model: state.model,
    complete: async (_request, options) => {
      prewriteSignal = options.signal;
      return new Promise(resolve => { release = () => resolve(response(validText('MANUAL'))); });
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  const result = await Promise.race([
    prewrite.consume({ reason: 'manual' }),
    new Promise(resolve => setTimeout(() => resolve({ timedOut: true }), 100)),
  ]);
  assert.equal(result.timedOut, undefined);
  assert.equal(result.reason, 'manual_compaction');
  assert.equal(prewriteSignal.aborted, true);
  release();
  await started;
  assert.equal(prewrite.record, null);
  assert.equal(fs.existsSync(state.directory), false);
});

test('cancelling after validation but before writing skips the compact file', async t => {
  const state = fixture(t);
  const controller = new AbortController();
  const prewrite = new SelfCompactionPrewrite({
    policy: state.subject,
    shouldCompact: () => true,
    estimateTokens: () => {
      controller.abort();
      return 1;
    },
    defaultSettings: { enabled: true, reserveTokens: 16_384 },
    log() {},
  });
  await prewrite.start({
    contextTokens: 70_000,
    contextWindow: 100_000,
    branchEntries: [{ id: 'written-leaf', type: 'message' }],
    sessionId: 'session-a',
    sessionFile: state.sessionFile,
    contextMessages: state.messages,
    systemPrompt: state.systemPrompt,
    tools: state.tools,
    model: state.model,
    complete: async () => response(validText('LAST-CHECK')),
  });
  const result = await prewrite.consume({
    reason: 'threshold',
    preparation: { firstKeptEntryId: 'pi-kept', tokensBefore: 70_000 },
    branchEntries: [{ id: 'pi-kept', type: 'message' }, { id: 'written-leaf', type: 'message' }],
    sessionId: 'session-a',
    sessionFile: state.sessionFile,
    model: state.model,
    projection: {
      entries: [{ sourceEntry: { id: 'pi-kept' }, messages: [{ role: 'user', content: 'kept' }] }],
      messages: [{ role: 'system', content: 'system' }],
    },
    signal: controller.signal,
  });
  assert.equal(result.cancel, true);
  assert.equal(fs.existsSync(state.directory), false);
});

test('a prewrite does not start below the lead line and rejects an orphan tool result', async t => {
  const state = fixture(t);
  const logs = [];
  const prewrite = new SelfCompactionPrewrite({
    policy: state.subject,
    shouldCompact: (tokens, window, settings) => settings.enabled && tokens > window - settings.reserveTokens,
    estimateTokens: () => 1,
    defaultSettings: { enabled: true, reserveTokens: 16_384 },
    log: message => logs.push(message),
  });
  assert.equal(prewrite.start({
    contextTokens: 20_000,
    contextWindow: 100_000,
    branchEntries: [{ id: 'below-line', type: 'message' }],
    sessionId: 'session-a',
    sessionFile: state.sessionFile,
    contextMessages: state.messages,
    systemPrompt: state.systemPrompt,
    tools: state.tools,
    model: state.model,
    complete: async () => response(validText('SHOULD-NOT-RUN')),
  }), null);

  const branchEntries = [
    { id: 'written-leaf', type: 'message' },
    { id: 'orphan-tool', type: 'message' },
  ];
  const started = prewrite.start({
    contextTokens: 70_000,
    contextWindow: 100_000,
    branchEntries,
    sessionId: 'session-a',
    sessionFile: state.sessionFile,
    contextMessages: state.messages,
    systemPrompt: state.systemPrompt,
    tools: state.tools,
    model: state.model,
    complete: async () => response(validText('ORPHAN')),
  });
  await started;
  const orphan = await prewrite.consume({
    reason: 'overflow',
    preparation: { firstKeptEntryId: 'orphan-tool', tokensBefore: 70_000 },
    branchEntries,
    sessionId: 'session-a',
    sessionFile: state.sessionFile,
    model: state.model,
    projection: {
      entries: [
        { sourceEntry: branchEntries[0], messages: [{ role: 'user', content: 'old' }] },
        { sourceEntry: branchEntries[1], messages: [{ role: 'toolResult', toolCallId: 'missing', content: 'orphan' }] },
      ],
      messages: [{ role: 'system', content: 'system' }],
    },
  });
  assert.equal(orphan.compaction, undefined);
  assert.equal(fs.existsSync(state.directory), false);
  assert.ok(logs.some(line => line.includes('保留段不完整')));
});

test('a valid retained message that exceeds the prewrite line falls back without writing', async t => {
  const state = fixture(t);
  const prewrite = new SelfCompactionPrewrite({
    policy: state.subject,
    shouldCompact: () => true,
    estimateTokens: () => 60_000,
    defaultSettings: { enabled: true, reserveTokens: 16_384 },
    log() {},
  });
  const branchEntries = [{ id: 'written-leaf', type: 'message' }];
  await prewrite.start({
    contextTokens: 70_000,
    contextWindow: 100_000,
    branchEntries,
    sessionId: 'session-a',
    sessionFile: state.sessionFile,
    contextMessages: state.messages,
    systemPrompt: state.systemPrompt,
    tools: state.tools,
    model: state.model,
    complete: async () => response(validText('TOO-LARGE')),
  });
  const result = await prewrite.consume({
    reason: 'overflow',
    preparation: { firstKeptEntryId: 'kept', tokensBefore: 70_000 },
    branchEntries: [...branchEntries, { id: 'kept', type: 'message' }],
    sessionId: 'session-a',
    sessionFile: state.sessionFile,
    model: state.model,
    projection: {
      entries: [{ sourceEntry: { id: 'kept' }, messages: [{ role: 'user', content: 'kept' }] }],
      messages: [{ role: 'system', content: 'system' }],
    },
  });

  assert.equal(result.fallback, true);
  assert.equal(result.reason, 'prewrite_does_not_fit');
  assert.equal(result.compaction, undefined);
  assert.equal(fs.existsSync(state.directory), false);
});

test('model, abort, and file failures fall back without cancelling native compaction', async t => {
  const failed = await compact(fixture(t), async () => { throw new Error('upstream failed'); });
  assert.equal(failed.reason, 'request_failed');
  assert.equal(failed.cancel, undefined);

  const abortedController = new AbortController();
  abortedController.abort();
  let abortedCalled = false;
  const aborted = await compact(fixture(t), async () => {
    abortedCalled = true;
    throw new Error('must not call after abort');
  }, { signal: abortedController.signal });
  assert.equal(aborted.reason, 'aborted');
  assert.equal(aborted.cancel, undefined);
  assert.equal(abortedCalled, false);

  const state = fixture(t);
  fs.rmSync(state.fallbackPath || path.join(state.root, 'fallback.md'));
  const unreadable = await compact(state, async () => response(validText()));
  assert.equal(unreadable.compaction, undefined);
  assert.equal(unreadable.reason, 'self_compaction_unavailable');
  assert.equal(unreadable.cancel, undefined);
});

test('the real Pi adapter registers turn-end prewrite and delegates compaction', async t => {
  const state = fixture(t);
  const { handlers } = await loadExtension(state);
  assert.equal(typeof handlers.turn_end, 'function');
  assert.equal(handlers.agent_end, undefined);
  handlers.session_start();
  let call;
  const result = await handlers.session_before_compact({
    reason: 'manual',
    preparation: state.preparation,
    branchEntries: [],
    signal: new AbortController().signal,
  }, {
    model: state.model,
    modelRegistry: {
      complete: async (model, request, options) => {
        call = { model, request, options };
        return response(validText('ADAPTER'));
      },
    },
    sessionManager: {
      buildSessionContext: () => ({ messages: state.messages }),
      getSessionId: () => 'adapter-session',
      getSessionFile: () => state.sessionFile,
    },
    getSystemPrompt: () => state.systemPrompt,
    ui: { notify() {} },
  });

  assert.ok(result.compaction);
  assert.equal(call.model, state.model);
  assert.equal(call.options.sessionId, 'adapter-session');
  assert.equal(call.options.reasoningEffort, 'none');
  assert.equal(call.request.messages.at(-1).content,
    'APP-REMINDER: 直接回在这里：不用调工具、不用写文件，回完就结束。\n\nSKILL-BODY\n');
});

test('the real Pi adapter uses the auth snapshot for formal and prewritten OpenAI compaction', async t => {
  for (const [oauth, expected] of [[true, 'low'], [false, undefined]]) {
    await t.test(oauth ? 'oauth' : 'api key', async child => {
      const state = fixture(child);
      state.model = {
        ...state.model,
        provider: 'openai',
        api: 'openai-responses',
        reasoning: true,
        thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high' },
      };
      const { handlers } = await loadExtension(state);
      handlers.session_start();
      const calls = [];
      let authReads = 0;
      let resolvePrewrite;
      const prewriteCalled = new Promise(resolve => { resolvePrewrite = resolve; });
      const modelRegistry = {
        isUsingOAuth(model) {
          authReads += 1;
          assert.equal(model, state.model);
          return oauth;
        },
        complete: async (_model, _request, options) => {
          calls.push(options);
          if (calls.length === 2) resolvePrewrite();
          return response(validText(oauth ? 'OAUTH' : 'API-KEY'));
        },
      };
      const sessionManager = {
        buildSessionContext: () => ({ messages: state.messages }),
        getBranch: () => [{ type: 'message', id: 'leaf', message: { role: 'assistant', stopReason: 'stop' } }],
        getSessionId: () => 'auth-session',
        getSessionFile: () => state.sessionFile,
      };
      const context = {
        model: state.model,
        modelRegistry,
        sessionManager,
        getContextUsage: () => ({ tokens: 70_000, contextWindow: 100_000 }),
        getSystemPrompt: () => state.systemPrompt,
        ui: { notify() {} },
      };
      await handlers.session_before_compact({
        reason: 'manual',
        preparation: state.preparation,
        branchEntries: [],
        signal: new AbortController().signal,
      }, context);
      handlers.turn_end({}, context);
      await prewriteCalled;
      assert.equal(calls[0].reasoningEffort, expected);
      assert.equal(calls[1].reasoningEffort, expected);
      assert.equal(authReads, 2);
    });
  }
});

test('the real Pi adapter converts a previous compaction summary before self-compaction', async t => {
  const state = fixture(t);
  state.messages = [
    ...state.messages,
    {
      role: 'compactionSummary',
      summary: 'FIRST-BLOCK-SUMMARY',
      tokensBefore: 80_000,
      timestamp: 100_001,
    },
    { role: 'user', content: [{ type: 'text', text: 'SECOND-TURN' }], timestamp: 100_002 },
  ];
  const { handlers } = await loadExtension(state);
  handlers.session_start();
  let call;
  const result = await handlers.session_before_compact({
    reason: 'threshold',
    preparation: state.preparation,
    branchEntries: [],
    signal: new AbortController().signal,
  }, {
    model: state.model,
    modelRegistry: {
      complete: async (model, request, options) => {
        call = { model, request, options };
        return response(validText('SECOND-BLOCK'));
      },
    },
    sessionManager: {
      buildSessionContext: () => ({ messages: state.messages }),
      getSessionId: () => 'second-compaction-session',
      getSessionFile: () => state.sessionFile,
    },
    getSystemPrompt: () => state.systemPrompt,
    ui: { notify() {} },
  });

  assert.ok(result.compaction);
  assert.ok(call);
  assert.equal(call.request.messages.some(message => message.role === 'compactionSummary'), false);
  const previous = call.request.messages.find(message => (
    message.role === 'user'
      && Array.isArray(message.content)
      && message.content.some(block => block.type === 'text'
        && block.text.includes('FIRST-BLOCK-SUMMARY'))
  ));
  assert.ok(previous);
});

test('the real Pi adapter converts retained summaries in the reduced request too', async t => {
  const state = fixture(t);
  const oldMessage = { role: 'user', content: [{ type: 'text', text: 'OLD-CONTEXT' }], timestamp: 100_001 };
  state.messages = [
    ...state.messages,
    {
      role: 'compactionSummary',
      summary: 'RETAINED-FIRST-BLOCK',
      tokensBefore: 80_000,
      timestamp: 100_002,
    },
    oldMessage,
    { role: 'user', content: [{ type: 'text', text: 'RECENT-CONTEXT' }], timestamp: 100_003 },
  ];
  state.preparation = {
    firstKeptEntryId: 'reduced-kept',
    tokensBefore: state.model.contextWindow,
    messagesToSummarize: [oldMessage],
    turnPrefixMessages: [],
  };
  const { handlers } = await loadExtension(state);
  handlers.session_start();
  let call;
  const result = await handlers.session_before_compact({
    reason: 'overflow',
    preparation: state.preparation,
    branchEntries: [],
    signal: new AbortController().signal,
  }, {
    model: state.model,
    modelRegistry: {
      complete: async (model, request, options) => {
        call = { model, request, options };
        return response(validText('REDUCED-SECOND-BLOCK'));
      },
    },
    sessionManager: {
      buildSessionContext: () => ({ messages: state.messages }),
      getSessionId: () => 'reduced-second-compaction-session',
      getSessionFile: () => state.sessionFile,
    },
    getSystemPrompt: () => state.systemPrompt,
    ui: { notify() {} },
  });

  assert.ok(result.compaction);
  assert.ok(call);
  assert.equal(call.request.messages.some(message => message.role === 'compactionSummary'), false);
  assert.ok(call.request.messages.some(message => (
    message.role === 'user'
      && Array.isArray(message.content)
      && message.content.some(block => block.type === 'text'
        && block.text.includes('RETAINED-FIRST-BLOCK'))
  )));
  assert.ok(call.request.messages.some(message => (
    message.role === 'user'
      && message.content?.includes('<conversation>')
      && message.content.includes('OLD-CONTEXT')
  )));
  const previousIndex = call.request.messages.findIndex(message => (
    message.role === 'user'
      && Array.isArray(message.content)
      && message.content.some(block => block.type === 'text'
        && block.text.includes('RETAINED-FIRST-BLOCK'))
  ));
  const conversationIndex = call.request.messages.findIndex(message => (
    message.role === 'user'
      && message.content?.includes('<conversation>')
  ));
  assert.ok(previousIndex >= 0);
  assert.ok(conversationIndex >= 0);
  assert.ok(previousIndex < conversationIndex);
});

test('an open-thread roster file appends the note and roster to the instruction', async t => {
  const threadsPath = path.join(t.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'mc-threads-')), 'threads.json');
  const notePath = path.join(path.dirname(threadsPath), 'note.md');
  fs.writeFileSync(threadsPath, JSON.stringify({
    names: ['线甲', '线乙'],
    prompt: '## 现在还开着的线（App 拉的）\n- 线甲 · 主人 示例甲 · 目标 甲的事\n- 线乙 · 主人 示例乙 · 目标 乙的事',
  }));
  fs.writeFileSync(notePath, '贴在这后面的那份名单是现在还开着的线。');
  const state = fixture(t, { threadsPath, threadsNotePath: notePath });
  const calls = [];
  const result = await compact(state, async (request) => {
    calls.push(request.messages.at(-1).content);
    return response(`${validText()}\n\n## 归线\n线甲｜甲这一段做了第一步\n`);
  });
  assert.ok(result.compaction, JSON.stringify(result));
  assert.ok(calls[0].includes('贴在这后面的那份名单'), 'the note text is attached');
  assert.ok(calls[0].includes('线甲 · 主人 示例甲'), 'the rendered roster rows are attached');
  assert.deepEqual(
    result.compaction.details.mousecrewSelfCompaction.threadNames,
    ['线甲', '线乙'],
    'the attached names ride the block for the backend to match');
});

test('a roster with an empty match list still attaches and marks nothing matchable', async t => {
  const threadsPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mc-threads-')), 'threads.json');
  fs.writeFileSync(threadsPath, JSON.stringify({
    names: [],
    prompt: '## 现在还开着的线（App 拉的）\n- 同线 · 主人 示例甲 · 目标 甲\n- 同线 · 主人 示例乙 · 目标 乙',
  }));
  const state = fixture(t, { threadsPath });
  const calls = [];
  const result = await compact(state, async (request) => {
    calls.push(request.messages.at(-1).content);
    return response(`${validText()}\n\n## 归线\n同线｜一步\n`);
  });
  assert.ok(result.compaction, JSON.stringify(result));
  assert.ok(calls[0].includes('现在还开着的线'),
    'the visible roster attaches even when no name can match');
  assert.deepEqual(result.compaction.details.mousecrewSelfCompaction.threadNames, [],
    'an empty match list rides the block so every 归线 line goes unclaimed');
});

test('a missing or empty roster file leaves the instruction byte-identical to today', async t => {
  const threadsPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mc-threads-')), 'threads.json');
  for (const written of [undefined, {}, { names: [], prompt: '' }]) {
    if (written === undefined) { try { fs.rmSync(threadsPath, { force: true }); } catch {} }
    else fs.writeFileSync(threadsPath, JSON.stringify(written));
    const state = fixture(t, { threadsPath });
    const calls = [];
    await compact(state, async (request) => {
      calls.push(request.messages.at(-1).content);
      return response(validText());
    });
    const plain = fixture(t);
    const plainCalls = [];
    await compact(plain, async (request) => {
      plainCalls.push(request.messages.at(-1).content);
      return response(validText());
    });
    assert.equal(calls[0], plainCalls[0], 'no roster means the prompt is today’s prompt');
  }
});

test('a roster that breaks the response budget is dropped, not the compaction', async t => {
  const threadsPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mc-threads-')), 'threads.json');
  fs.writeFileSync(threadsPath, JSON.stringify({
    names: ['线甲'], prompt: `## 现在还开着的线\n${'- 线'.padEnd(80_000, '长')}`,
  }));
  const state = fixture(t, { threadsPath });
  // 名单 20k 字 ≈ 5000 tokens：加了名单预算不够，拿掉够。
  state.model.contextWindow = 40_000;
  const calls = [];
  const result = await compact(state, async (request) => {
    calls.push(request.messages.at(-1).content);
    return response(validText());
  });
  assert.ok(result.compaction, JSON.stringify(result));
  assert.ok(!calls[0].includes('现在还开着的线'),
    'the over-long roster was dropped and the plain instruction went out');
  assert.equal(result.compaction.details.mousecrewSelfCompaction.threadNames, undefined);
});

test('a companion block writes the whole reply and never asks for the details section', async t => {
  const state = fixture(t, { requireDetails: false });
  const calls = [];
  const text = '她今天有点累。\n\n## 还没完的\n吃药，到 11 月 30 日';
  const result = await compact(state, async (request) => {
    calls.push(request.messages.at(-1).content);
    return response(text);
  });
  assert.ok(result.compaction, JSON.stringify(result));
  assert.deepEqual(calls, [
    'APP-REMINDER: 直接回在这里：不用调工具、不用写文件，回完就结束。\n\nSKILL-BODY\n',
  ]);
  assert.equal(result.compaction.summary.startsWith(`${text}\n\n`), true);
  assert.equal(result.compaction.summary.includes('手上的事·详情'), false);
  assert.equal(fs.readFileSync(result.compaction.details.mousecrewSelfCompaction.file, 'utf8'), text);
});

test('a companion block with an empty reply still returns to Pi', async t => {
  const state = fixture(t, { requireDetails: false });
  const result = await compact(state, async () => response('   '));
  assert.equal(result.compaction, undefined);
  assert.equal(result.reason, 'empty_response');
  assert.deepEqual(fs.readdirSync(state.directory), []);
});

test('a work-companion block appends the details file and keeps that section out of the summary', async t => {
  const details = '## 手上的事·详情\n这一回「还没完的」写完不停。\n';
  const state = fixture(t, { detailsBody: details });
  const calls = [];
  const text = '这一窗的活\n\n## 标题\nx\n\n## 做到一半的\n无\n\n## 她拍了板、还没动手的\n无\n\n## 随口提的\n无';
  const result = await compact(state, async (request) => {
    calls.push(request.messages.at(-1).content);
    return response(`${text}\n\n## 手上的事·详情\nDETAIL-ONLY`);
  });
  assert.ok(result.compaction, JSON.stringify(result));
  assert.deepEqual(calls, [
    `APP-REMINDER: 直接回在这里：不用调工具、不用写文件，回完就结束。\n\nSKILL-BODY\n\n${details}`,
  ]);
  assert.equal(result.compaction.summary.startsWith(`${text}\n\n`), true);
  assert.equal(result.compaction.summary.includes('DETAIL-ONLY'), false);
  assert.equal(fs.readFileSync(result.compaction.details.mousecrewSelfCompaction.file, 'utf8'), `${text}\n\n## 手上的事·详情\nDETAIL-ONLY`);
});

test('a work-companion block without the details section keeps retrying and returns to Pi', async t => {
  const state = fixture(t, { detailsBody: '## 手上的事·详情\n。\n' });
  let calls = 0;
  const result = await compact(state, async () => {
    calls += 1;
    return response('AVENUE WITHOUT DETAILS');
  });
  assert.equal(calls, SelfCompaction.MAX_ATTEMPTS);
  assert.equal(result.compaction, undefined);
  assert.equal(result.reason, 'missing_details');
  assert.deepEqual(fs.readdirSync(state.directory), []);
});

test('the prewrite asks for exactly the block the compaction asks for in every mode', async t => {
  const details = '## 手上的事·详情\n详情留在文件\n';
  for (const [name, overrides] of [
    ['work', {}],
    ['companion', { requireDetails: false }],
    ['work-companion', { detailsBody: details }],
  ]) {
    await t.test(name, async t2 => {
      const state = fixture(t2, overrides);
      const logs = [];
      const prewrite = makePrewrite(state, logs);
      const prompts = [];
      const started = prewrite.start(prewriteStartArgs(
        state,
        [{ type: 'message', id: 'leaf', message: { role: 'assistant', stopReason: 'stop' } }],
        'PRE',
        {
          complete: async (request) => {
            prompts.push(request.messages.at(-1).content);
            return response(validText('PRE'));
          },
        },
      ));
      assert.ok(started, name);
      await started;
      assert.deepEqual(prompts, [state.subject.instruction()], name);
    });
  }
});

test('the Pi adapter refuses a details file that is not a path or a non-boolean details switch', async t => {
  for (const [name, overrides] of [['detailsPath', { detailsPath: 7 }], ['requireDetails', { requireDetails: 'no' }]]) {
    await t.test(name, async t2 => {
      const state = fixture(t2);
      const { handlers } = await loadExtension(state, overrides);
      assert.throws(() => handlers.session_start(), new RegExp(`requires ${name}`));
    });
  }
});
