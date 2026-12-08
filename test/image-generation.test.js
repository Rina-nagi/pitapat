const test = require('node:test');
const cleanupDirs = [];
test.after(() => {
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
});
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const ImageGeneration = require('../src/lib/ImageGeneration');
const { normalizeAgent } = require('../src/config');
const { build } = require('../src/server');
const createFakePiAuth = require('./fixtures/pi-auth-recovery-fake.cjs');
const assertPrivateFile = require('./assert-private-file');
// 工具结果只往模型送一份：模型看到的就是 content[0].text 里那份文字。
function payload(result) {
  return JSON.parse(result.content[0].text);
}


const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const TOKEN_FILE_VALUE = 'image-mcp-loopback-token';

function jwt(name) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode({
    exp: Math.floor(Date.now() / 1000) + 10 * 86400,
    'https://api.openai.com/auth': { chatgpt_account_id: `account-${name}` },
  })}.signature-${name}`;
}

function stream(image = PNG, revisedPrompt = 'A revised mouse prompt') {
  return [
    'data: {"type":"response.created"}',
    `data: ${JSON.stringify({
      type: 'response.output_item.done',
      item: { type: 'image_generation_call', result: image, revised_prompt: revisedPrompt },
    })}`,
    'data: {"type":"response.completed","response":{"status":"completed"}}',
  ].join('\n\n');
}

function response(body, status = 200, headers = {}) {
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream', ...headers } });
}

function fixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-image-generation-'));
  cleanupDirs.push(root);
  const caller = normalizeAgent({
    id: 'claude-window', transport: 'local', runner: 'claude', workDir: root,
  });
  const workspace = {
    id: 'seat', workDir: root, env: { PATH: '/workspace/bin', PI_CODING_AGENT_DIR: '/workspace/pi-agent' },
  };
  const auth = normalizeAgent({
    id: 'pi-window', transport: 'local', runner: 'pi', workDir: root, workspace: 'seat',
    pi: {
      provider: 'kimi-coding', model: 'k3', command: ['/app/node', '/app/pi.js'],
      env: { ELECTRON_RUN_AS_NODE: '1', PI_CODING_AGENT_DIR: '/app/pi-agent' },
    },
  }, [workspace]);
  const agents = overrides.agents || [caller, auth];
  const manager = {
    get: (id) => agents.find((agent) => agent.id === id) || null,
    list: () => agents,
  };
  return { root, manager };
}

test('recorded Codex SSE is saved as PNG with its actual dimensions and no token output', async (t) => {
  const { root, manager } = fixture(t);
  const token = jwt('first');
  const commands = [];
  const requests = [];
  const images = new ImageGeneration({
    manager,
    now: () => new Date('2026-09-27T01:02:03.000Z'),
    randomUUID: () => '12345678-1234-1234-1234-123456789012',
    runCommand: async (command, args, options) => {
      commands.push({ command, args, options });
      return { stdout: `${token}\n`, stderr: '' };
    },
    fetch: async (url, options) => {
      requests.push({ url, options });
      return response(stream(), 200, { 'x-codex-primary-used-percent': '17' });
    },
  });

  const result = await images.generate('claude-window', {
    prompt: 'An old mouse wearing glasses and typing at a keyboard', size: '1024x1024',
  });

  assert.equal(result.size, '1x1');
  assert.equal(result.revised_prompt, 'A revised mouse prompt');
  assert.equal(result.quotaUsedPercent, '17');
  assert.equal(path.dirname(result.path), path.join(fs.realpathSync(root), 'generated-images'));
  assert.match(path.basename(result.path), /^an-old-mouse-wearing-glasses-and-typing-at-a-key-/);
  assert.deepEqual(fs.readFileSync(result.path), Buffer.from(PNG, 'base64'));
  assertPrivateFile(result.path, () => assert.equal(fs.statSync(result.path).mode & 0o777, 0o600));
  assert.deepEqual(commands[0].args.slice(-6), [
    'auth', 'print-bearer-token', '--provider', 'openai-codex', '--min-expiry', '5m',
  ]);
  assert.equal(commands[0].options.env.PI_CODING_AGENT_DIR, '/app/pi-agent');
  assert.equal(commands[0].options.env.PATH, '/workspace/bin');
  assert.equal(commands[0].options.cwd, root);
  assert.equal(requests[0].url, 'https://chatgpt.com/backend-api/codex/responses');
  assert.equal(requests[0].options.headers.Authorization, `Bearer ${token}`);
  assert.equal(requests[0].options.headers['chatgpt-account-id'], 'account-first');
  const body = JSON.parse(requests[0].options.body);
  assert.equal(body.tool_choice, 'required');
  assert.deepEqual(body.tools, [{
    type: 'image_generation', quality: 'low', size: '1024x1024', output_format: 'png',
  }]);
  assert.equal(JSON.stringify(result).includes(token), false);
});

test('missing App Pi credentials returns the login instruction without making a request', async (t) => {
  const base = fixture(t);
  const caller = base.manager.get('claude-window');
  let requests = 0;
  const images = new ImageGeneration({
    manager: { get: base.manager.get, list: () => [caller] },
    fetch: async () => { requests += 1; },
  });
  await assert.rejects(
    images.generate('claude-window', { prompt: 'A mouse' }),
    /requires signing in to a ChatGPT \/ Codex subscription/,
  );
  assert.equal(requests, 0);
});

test('a 401 delegates forced refresh to Pi and retries once with the rotated token', async (t) => {
  const { manager } = fixture(t);
  const fake = createFakePiAuth({ tokenFor: name => jwt(name), storedOffsetMs: 700 });
  const first = fake.current.access;
  const authorizations = [];
  const images = new ImageGeneration({
    manager,
    runCommand: fake.runCommand,
    readCredential: fake.readCredential,
    fetch: async (_url, options) => {
      authorizations.push(options.headers.Authorization);
      return authorizations.length === 1
        ? response('{"error":{"message":"expired"}}', 401)
        : response(stream(PNG, `tokens ${first} ${fake.current.access}`));
    },
  });

  const result = await images.generate('claude-window', { prompt: 'A refreshed mouse' });
  assert.equal(result.size, '1x1');
  assert.equal(fake.forceCount, 1);
  assert.equal(fake.refreshed, true, 'the OAuth stored expiry must drive the refresh');
  assert.deepEqual(authorizations, [`Bearer ${first}`, `Bearer ${fake.current.access}`]);
  assert.equal(result.revised_prompt.includes(first), false);
  assert.equal(result.revised_prompt.includes(fake.current.access), false);
  assert.equal(result.revised_prompt, 'tokens [redacted] [redacted]');
});

test('a failed Pi refresh returns a readable 401 without exposing the bearer token', async (t) => {
  const { manager } = fixture(t);
  const fake = createFakePiAuth({ tokenFor: name => jwt(name), fail: true });
  const token = fake.current.access;
  const images = new ImageGeneration({
    manager,
    runCommand: fake.runCommand,
    readCredential: fake.readCredential,
    fetch: async () => response(`provider echoed ${token}`, 401),
  });

  let message;
  try {
    await images.generate('claude-window', { prompt: 'A private mouse' });
  } catch (error) {
    message = error.publicMessage;
  }
  assert.match(message, /status 401.*sign in/i);
  assert.equal(message.includes(token), false);
  assert.equal(fake.forceCount, 1);
});

test('decoded provider errors and revised prompts redact the active bearer token', async (t) => {
  const { manager } = fixture(t);
  const token = jwt('visible-output');
  const escaped = Array.from(token)
    .map((character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`)
    .join('');
  const bodies = [
    `{"error":{"message":"provider echoed ${escaped}"}}`,
    stream(PNG, `provider echoed ${token}`),
  ];
  const images = new ImageGeneration({
    manager,
    runCommand: async () => ({ stdout: token, stderr: '' }),
    fetch: async () => response(bodies.shift(), bodies.length === 1 ? 400 : 200),
  });

  await assert.rejects(
    images.generate('claude-window', { prompt: 'Redact an escaped error' }),
    (error) => {
      assert.equal(error.publicMessage.includes(token), false);
      assert.match(error.publicMessage, /\[redacted\]/);
      return true;
    },
  );
  const result = await images.generate('claude-window', { prompt: 'Redact a revised prompt' });
  assert.equal(result.revised_prompt.includes(token), false);
  assert.match(result.revised_prompt, /\[redacted\]/);
});

test('missing image calls and invalid base64 are explicit stream failures', async (t) => {
  const { manager } = fixture(t);
  const token = jwt('failure');
  const bodies = [
    'data: {"type":"response.completed","response":{"status":"completed"}}',
    stream('not base64'),
  ];
  const images = new ImageGeneration({
    manager,
    runCommand: async () => ({ stdout: token, stderr: '' }),
    fetch: async () => response(bodies.shift()),
  });

  await assert.rejects(images.generate('claude-window', { prompt: 'No image' }), (error) => {
    assert.match(error.publicMessage, /ended without an image/);
    assert.equal(error.publicStatus, 200);
    assert.equal(error.publicCode, 'IMAGE_STREAM_MISSING');
    return true;
  });
  await assert.rejects(images.generate('claude-window', { prompt: 'Bad image' }), (error) => {
    assert.match(error.publicMessage, /invalid base64 image data/);
    assert.equal(error.publicStatus, 200);
    assert.equal(error.publicCode, 'IMAGE_BASE64_INVALID');
    return true;
  });
});

test('the generated-images directory cannot redirect writes outside the workspace', async (t) => {
  const { root, manager } = fixture(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-image-outside-'));
  cleanupDirs.push(outside);
  fs.symlinkSync(outside, path.join(root, 'generated-images'), 'dir');
  const images = new ImageGeneration({
    manager,
    runCommand: async () => ({ stdout: jwt('storage'), stderr: '' }),
    fetch: async () => response(stream()),
  });

  await assert.rejects(
    images.generate('claude-window', { prompt: 'Do not escape' }),
    /plain directory inside the workspace/,
  );
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('the assembled authenticated MCP exposes generate_image and returns tool errors in-band', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-image-mcp-'));
  cleanupDirs.push(root);
  const tokenFile = path.join(root, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN_FILE_VALUE }), { mode: 0o600 });
  const imageMcp = { url: 'http://127.0.0.1:0/mcp/image', tokenFile };
  const agents = [normalizeAgent({
    id: 'claude-window', transport: 'local', workDir: root,
  }, [], { imageMcp })];
  const providerToken = jwt('mcp-output');
  const authAgent = {
    id: 'pi-window', transport: 'local', workDir: path.join(root, 'pi'),
    pi: { command: ['/app/node', '/app/pi.js'], env: { PI_CODING_AGENT_DIR: '/app/pi-agent' } },
  };
  const coreManager = {
    get: (id) => agents.find((agent) => agent.id === id) || null,
    list: () => [...agents, authAgent],
  };
  let providerCalls = 0;
  let credentialCalls = 0;
  const imageGeneration = new ImageGeneration({
    manager: coreManager,
    runCommand: async () => {
      credentialCalls += 1;
      return { stdout: providerToken, stderr: '' };
    },
    fetch: async (_url, options) => {
      providerCalls += 1;
      const prompt = JSON.parse(options.body).input[0].content[0].text;
      return prompt === 'missing'
        ? response('data: {"type":"response.completed","response":{"status":"completed"}}')
        : response(stream(PNG, `A revised prompt with ${providerToken}`));
    },
  });
  const config = {
    host: '127.0.0.1', port: 0,
    dbPath: path.join(root, 'test.db'), archivePath: path.join(root, 'archive.jsonl'),
    projectsDir: path.join(root, 'projects'),
    projectDiscoveryFile: path.join(root, 'project-discovery.json'),
    tokenFile, nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false }, workspaces: [], imageMcp,
  };
  const ctx = build({ config, agents, roster: agents }, { imageGeneration });
  const server = http.createServer(ctx.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    ctx.projectDocuments.detach();
    ctx.meetings.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.manager.destroyAll();
    await ctx.store.close();
    if (server.closeAllConnections) server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const url = new URL(`http://127.0.0.1:${server.address().port}/mcp/image`);

  const unauthorized = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    }),
  });
  assert.equal(unauthorized.status, 401);

  const client = new Client({ name: 'image-mcp-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: {
      headers: {
        Authorization: `Bearer ${TOKEN_FILE_VALUE}`,
        'X-Mousecrew-Agent': 'claude-window',
      },
    },
  });
  await client.connect(transport);
  t.after(() => client.close());
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map(({ name }) => name), ['generate_image']);
  const unknown = await client.callTool({ name: 'not_a_registered_tool', arguments: {} });
  assert.equal(unknown.isError, true);
  assert.deepEqual(JSON.parse(unknown.content[0].text), {
    error: 'Unknown image tool.', code: 'UNKNOWN_TOOL',
  });
  assert.equal(providerCalls, 0);
  assert.equal(credentialCalls, 0);
  assert.equal(fs.existsSync(path.join(root, 'generated-images')), false);
  const made = await client.callTool({
    name: 'generate_image', arguments: { prompt: 'A mouse', size: '1536x1024' },
  });
  assert.equal(
    path.dirname(payload(made).path),
    path.join(fs.realpathSync(root), 'generated-images'),
  );
  assert.equal(payload(made).revised_prompt, 'A revised prompt with [redacted]');
  assert.equal(payload(made).size, '1x1');
  assert.equal(made.structuredContent, undefined);
  assert.equal(JSON.stringify(made).includes(providerToken), false);
  const failed = await client.callTool({ name: 'generate_image', arguments: { prompt: 'missing' } });
  assert.equal(failed.isError, true);
  assert.deepEqual(JSON.parse(failed.content[0].text), {
    error: 'Image generation stream ended without an image.',
    code: 'IMAGE_STREAM_MISSING', status: 200,
  });
  assert.equal(providerCalls, 2);
  assert.equal(credentialCalls, 2);
});
