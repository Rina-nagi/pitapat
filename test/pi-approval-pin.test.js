require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const zlib = require('node:zlib');
const { PI_APPROVAL_POLICY } = require('../src/lib/pi-approval-policy');

const PI_ROOT = path.resolve(__dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent');
const APPROVAL_EXTENSION = path.resolve(__dirname, '../kit/pi/approval.js');
const GATEWAY_FIXTURE = path.resolve(__dirname, 'fixtures/pi-mcp-gateway-fixture.js');
const CALLS = Symbol.for('mousecrew.test.piGatewayCalls');
const SERVERS = ['kimi-cu', 'mousecrew_crew', 'mousecrew_todo'];
const APP_SERVERS = ['mousecrew_crew', 'mousecrew_todo'];

function fakeToken() {
  const payload = Buffer.from(JSON.stringify({
    'https://api.openai.com/auth': { chatgpt_account_id: 'approval-pin-probe-account' },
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

function sse(events) {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function finalText(id) {
  const item = { type: 'message', id: `${id}-item`, role: 'assistant', content: [{ type: 'output_text', text: 'done' }], phase: 'final_answer' };
  return sse([
    { type: 'response.created', response: { id, status: 'in_progress' } },
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.output_text.delta', output_index: 0, delta: 'done' },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id, status: 'completed', output: [item], usage: { input_tokens: 20, output_tokens: 4, total_tokens: 24 } } },
  ]);
}

function gatewayCall(id, args) {
  const item = { type: 'function_call', id: `${id}-item`, call_id: `${id}-call`, name: 'mcp', arguments: JSON.stringify(args) };
  return sse([
    { type: 'response.created', response: { id, status: 'in_progress' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: item.arguments },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id, status: 'completed', output: [item], usage: { input_tokens: 20, output_tokens: 4, total_tokens: 24 } } },
  ]);
}

async function session(t) {
  const pi = await import(pathToFileURL(path.join(PI_ROOT, 'dist/index.js')).href);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-pi-approval-pin-'));
  const modelRuntime = await pi.ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerProvider('openai-codex', { apiKey: fakeToken(), baseUrl: 'https://approval-pin.invalid' });
  const settingsManager = pi.SettingsManager.inMemory({
    compaction: { enabled: false }, retry: { enabled: false }, transport: 'sse', defaultTools: [],
  });
  const policy = {
    ...PI_APPROVAL_POLICY, mcpServers: SERVERS, appMcpServers: APP_SERVERS, mcpExtension: GATEWAY_FIXTURE,
  };
  const services = await pi.createAgentSessionServices({
    cwd: root,
    agentDir: path.join(root, 'agent'),
    settingsManager,
    modelRuntime,
    extensionFlagValues: new Map([
      ['mousecrew-approval-policy', JSON.stringify(policy)],
      ['mousecrew-test-gateway-servers', JSON.stringify(SERVERS)],
    ]),
    resourceLoaderOptions: {
      additionalExtensionPaths: [APPROVAL_EXTENSION, GATEWAY_FIXTURE],
      noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    },
  });
  const baseModel = modelRuntime.getModel('openai-codex', 'gpt-5.6-sol');
  const model = { ...baseModel, baseUrl: 'https://approval-pin.invalid', contextWindow: 100_000, maxTokens: 100_000 };
  const { session: agent } = await pi.createAgentSessionFromServices({
    services, sessionManager: pi.SessionManager.create(root, path.join(root, 'sessions')), model,
  });
  await agent.bindExtensions({});
  const originalFetch = globalThis.fetch;
  const requests = [];
  let reply = null;
  globalThis.fetch = async (url, init = {}) => {
    requests.push(requestBody(init));
    return reply(requests.length);
  };
  globalThis[CALLS] = [];
  t.after(async () => {
    agent.abort();
    await agent.waitForIdle();
    globalThis.fetch = originalFetch;
    delete globalThis[CALLS];
    agent.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    requests,
    async ask(args) {
      const before = requests.length;
      reply = count => (count === before + 1 ? gatewayCall(`call-${count}`, args) : finalText(`final-${count}`));
      await agent.prompt('use the gateway');
      await agent.waitForIdle();
      return globalThis[CALLS].splice(0);
    },
  };
}

test('an unscoped App gateway call runs through the real pi loop pinned to its App server', async (t) => {
  const pi = await session(t);
  assert.deepEqual(await pi.ask({ tool: 'mousecrew_todo_todo_list', args: { todos: [] } }), [
    { tool: 'mousecrew_todo_todo_list', args: { todos: [] }, server: 'mousecrew_todo' },
  ]);
  assert.deepEqual(await pi.ask({ tool: 'thread_set', args: { name: 'line' } }), [
    { tool: 'thread_set', args: { name: 'line' }, server: 'mousecrew_crew' },
  ]);
  assert.deepEqual(await pi.ask({ server: 'mousecrew_crew', tool: 'order_show', args: { id: 'WO-1' } }), [
    { server: 'mousecrew_crew', tool: 'order_show', args: { id: 'WO-1' } },
  ]);
  assert.deepEqual(await pi.ask({ tool: 'kimi-cu_list_apps', args: {} }), []);
  assert.ok(pi.requests.length >= 8);
});
