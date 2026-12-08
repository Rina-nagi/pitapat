const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function loadGuard(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-pi-handoff-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const piPath = path.resolve(
    __dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js',
  );
  const piModule = await import(pathToFileURL(piPath).href);
  const loader = new piModule.DefaultResourceLoader({
    cwd: root,
    agentDir: path.join(root, 'agent'),
    settingsManager: piModule.SettingsManager.inMemory({
      packages: [], extensions: [], skills: [], prompts: [], themes: [],
    }),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalExtensionPaths: [path.resolve(__dirname, '../kit/pi/handoffPrewriteGuard.ts')],
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 1);
  loaded.runtime.flagValues.set('mousecrew-handoff-crew-tools', true);
  return {
    root,
    handler: loaded.extensions[0].handlers.get('tool_call')[0],
    compactHandler: loaded.extensions[0].handlers.get('session_before_compact')[0],
    runtime: loaded.runtime,
  };
}

function crewEvents(tool, args = {}) {
  return [
    ['proxy', { toolName: 'mcp', input: {
      server: 'mousecrew_crew', tool: `mousecrew_crew_${tool}`, args,
    } }],
    ['direct', { toolName: `mousecrew_crew_${tool}`, input: args }],
  ];
}

const GENERAL_BLOCK = '读文件用 read；能归到线上的照写法归过去，线工具连不上就写成完整的卡；bash、background_run、改工单、发群都用不了。';
const PLAN_BLOCK = 'thread_log 不能带 plan；带 check 时要同时带非空 evidence，不勾计划就带 no_plan_change。';

function blockedReason(toolName, detail) {
  return `后台分叉只许读取资料、归线并回交接；${toolName} 已拦下。${detail}继续归线，最后一条只回交接。`;
}

function readOnlyBlockedReason(toolName) {
  return `后台分叉只许读取资料并回交接；${toolName} 已拦下。别换工具重试，直接回到最后一条交接。`;
}

test('the Pi handoff guard permits reads and every valid shape of the five work-handoff crew tools', async t => {
  const state = await loadGuard(t);
  const workNote = fs.readFileSync(path.resolve(__dirname, '../kit/seat/handoff-prewrite-work-note.md'), 'utf8');
  assert.ok(workNote.includes('thread_log 要带 no_plan_change，或者 check 加 evidence；不能带 plan。'));
  for (const toolName of ['read', 'grep', 'find', 'ls']) {
    assert.equal(await state.handler({ toolName, input: { path: 'anything' } }, {}), undefined);
  }
  for (const tool of ['thread_list', 'thread_show', 'thread_new', 'thread_log', 'order_show']) {
    const args = tool === 'thread_log'
      ? { name: 'Work', what: 'new progress', no_plan_change: true }
      : {};
    for (const [shape, event] of crewEvents(tool, args)) {
      assert.equal(await state.handler(event, {}), undefined, `${tool} ${shape}`);
    }
  }
  assert.equal(await state.handler({
    toolName: 'mcp', input: {
      server: 'mousecrew_crew', tool: 'mousecrew_crew_thread_log',
      args: JSON.stringify({ name: 'Work', what: 'string args', no_plan_change: true }),
    },
  }, {}), undefined, 'proxy JSON string args');
  assert.equal(await state.handler({
    toolName: 'mcp', input: {
      server: 'mousecrew_crew', tool: 'thread_show', args: {},
    },
  }, {}), undefined, 'server plus bare crew tool');
  for (const [, event] of crewEvents('thread_log', {
    name: 'Work', what: 'checked', check: 1, evidence: '真实入口已通过',
  })) assert.equal(await state.handler(event, {}), undefined, 'check with evidence');
});

test('the Pi handoff guard blocks writes, plan changes, malformed proxies, and every other capability', async t => {
  const state = await loadGuard(t);
  for (const [label, input] of [
    ['plan', { name: 'Work', what: 'progress', plan: 'next' }],
    ['check missing evidence', { name: 'Work', what: 'progress', check: 1 }],
    ['check empty evidence', { name: 'Work', what: 'progress', check: 1, evidence: '  ' }],
  ]) {
    for (const [shape, event] of crewEvents('thread_log', input)) {
      assert.deepEqual(await state.handler(event, {}), {
        block: true,
        reason: blockedReason(event.toolName, PLAN_BLOCK),
      }, `${label} ${shape}`);
    }
    const stringEvent = {
      toolName: 'mcp', input: {
        server: 'mousecrew_crew', tool: 'thread_log', args: JSON.stringify(input),
      },
    };
    assert.deepEqual(await state.handler(stringEvent, {}), {
      block: true,
      reason: blockedReason('mcp', PLAN_BLOCK),
    }, `${label} proxy JSON string`);
  }

  for (const tool of ['thread_set', 'thread_finish', 'thread_ask', 'order_accept', 'group_reply_to']) {
    for (const [shape, event] of crewEvents(tool)) {
      assert.deepEqual(await state.handler(event, {}), {
        block: true,
        reason: blockedReason(event.toolName, GENERAL_BLOCK),
      }, `${tool} ${shape}`);
    }
  }

  for (const tool of ['thread_list', 'thread_show', 'thread_new', 'thread_log', 'order_show']) {
    const toolName = `mcp__mousecrew_crew__${tool}`;
    assert.deepEqual(await state.handler({ toolName, input: {} }, {}), {
      block: true,
      reason: blockedReason(toolName, GENERAL_BLOCK),
    }, `${tool} namespaced`);
  }

  for (const [key, value] of [
    ['action', 'install'], ['search', 'thread'], ['describe', 'thread_log'],
    ['connect', 'mousecrew_crew'], ['unknown', true],
  ]) {
    assert.deepEqual(await state.handler({
      toolName: 'mcp', input: {
        server: 'mousecrew_crew', tool: 'mousecrew_crew_thread_log', args: {}, [key]: value,
      },
    }, {}), {
      block: true,
      reason: blockedReason('mcp', GENERAL_BLOCK),
    }, `proxy ${key}`);
  }

  for (const [toolName, input] of [
    ['write', { path: '/tmp/handoff.md', content: 'x' }],
    ['write', { path: '/tmp/anything.md', content: 'x' }],
    ['edit', { path: '/tmp/handoff.md' }],
    ['bash', { command: 'true' }],
    ['background_run', { command: 'true' }],
    ['mousecrew_crew_order_comment', { id: 'order-1', text: 'x' }],
    ['mcp', { server: 'mousecrew_crew', tool: 'mousecrew_crew_order_comment', args: {} }],
    ['mcp', { search: 'thread_log' }],
    ['mcp', { server: 'mousecrew_crew' }],
    ['mcp', { server: 'mousecrew_browser' }],
    ['mcp', { tool: 'thread_log', args: {} }],
    ['mcp', { server: 'mousecrew_browser', tool: 'thread_log', args: {} }],
    ['mcp', { server: 'mousecrew_browser', tool: 'mousecrew_crew_thread_log', args: {} }],
    ['mcp', { server: 'mousecrew_crew', tool: 'thread_log_x', args: {} }],
    ['mousecrew_crew_thread_log_x', { name: 'Work', what: 'wrong' }],
    ['mcp__mousecrew_crew__thread_log_x', { name: 'Work', what: 'wrong' }],
  ]) {
    const result = await state.handler({ toolName, input }, {});
    assert.deepEqual(result, {
      block: true,
      reason: blockedReason(toolName, GENERAL_BLOCK),
    }, toolName);
    assert.equal(result.reason.includes('/tmp/'), false);
  }
});

test('the companion Pi handoff guard permits reads only', async t => {
  const state = await loadGuard(t);
  state.runtime.flagValues.delete('mousecrew-handoff-crew-tools');
  assert.equal(await state.handler({ toolName: 'read', input: { path: 'anything' } }, {}), undefined);
  for (const toolName of ['write', 'bash', 'mousecrew_crew_thread_log']) {
    assert.deepEqual(await state.handler({ toolName, input: {} }, {}), {
      block: true,
      reason: readOnlyBlockedReason(toolName),
    });
  }
});

function memoryEvents(tool, args) {
  return [
    ['proxy', { toolName: 'mcp', input: { server: 'mousecrew_memory', tool, args } }],
    ['proxy prefixed', { toolName: 'mcp', input: { server: 'mousecrew_memory', tool: `mousecrew_memory_${tool}`, args } }],
    ['proxy unscoped', { toolName: 'mcp', input: { tool: `mousecrew_memory_${tool}`, args } }],
    ['direct', { toolName: `mousecrew_memory_${tool}`, input: args }],
  ];
}

test('both Pi handoff guards permit memory_search and block memory_add', async t => {
  const state = await loadGuard(t);
  for (const work of [true, false]) {
    if (work) state.runtime.flagValues.set('mousecrew-handoff-crew-tools', true);
    else state.runtime.flagValues.delete('mousecrew-handoff-crew-tools');
    const blocked = toolName => ({
      block: true,
      reason: work ? blockedReason(toolName, GENERAL_BLOCK) : readOnlyBlockedReason(toolName),
    });
    for (const [shape, event] of memoryEvents('memory_search', { query: '仙人掌' })) {
      assert.equal(await state.handler(event, {}), undefined, `work=${work} ${shape}`);
    }
    for (const [shape, event] of memoryEvents('memory_add', { content: 'x', quote: 'x' })) {
      assert.deepEqual(await state.handler(event, {}), blocked(event.toolName), `work=${work} add ${shape}`);
    }
    for (const [toolName, input] of [
      ['mcp', { server: 'mousecrew_crew', tool: 'memory_search', args: {} }],
      ['mcp', { server: 'mousecrew_memory', tool: 'memory_search', args: {}, search: 'x' }],
      ['mcp__mousecrew_memory__memory_search', { query: 'x' }],
      ['mousecrew_crew_memory_search', { query: 'x' }],
    ]) assert.deepEqual(await state.handler({ toolName, input }, {}), blocked(toolName), `work=${work} ${toolName}`);
  }
});

test('the Pi handoff guard cancels compaction inside the private fork', async t => {
  const state = await loadGuard(t);
  assert.deepEqual(await state.compactHandler({}, {}), { cancel: true });
});
