const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const pgrepFlBlockReason = require('../kit/core/pgrep-fl/pgrepFlBlockReason');

const GUARD_EXTENSION = path.resolve(__dirname, '../kit/pi/pgrepFlGuard.js');
const APPROVAL_EXTENSION = path.resolve(__dirname, '../kit/pi/approval.js');

const BLOCK_CASES = [
  'pgrep -fl mousecrew',
  'pgrep -lf pi',
  'pgrep -f -l mousecrew',
  'echo x; pgrep -afl node | head',
  "bash -c 'pgrep -fl node'",
  '/usr/bin/pgrep -lf node',
  'pgrep -f "node" -l',
  "pgrep -f 'a -l b'",
  'pgrep\t-fl\tnode',
  'sudo pgrep -fl x',
  'pgrep -fLl x',
];

const ALLOW_CASES = [
  'pgrep -f mousecrew',
  'pgrep -x tail',
  'pgrep -l node',
  'pgrep -f "[p]i-watch.sh"',
  'pgrep -f mousecrew | wc -l; ls -l',
  'pgrep -fl mousecrew | wc -l # habit-ok',
  'cat <<EOF\npgrep -fl node\nEOF',
  'pgrep -fa node',
  'pgrep -f node && pgrep -l node',
  'ps -E -p 1',
  'pgrep -F pidfile -l',
];

test('pgrep -fl judgement: every blocked case of the table', () => {
  for (const command of BLOCK_CASES) {
    const reason = pgrepFlBlockReason(command);
    assert.equal(typeof reason, 'string', `should block: ${JSON.stringify(command)}`);
    assert.ok(reason.startsWith('`'), reason);
  }
});

test('pgrep -fl judgement: every allowed case of the table', () => {
  for (const command of ALLOW_CASES) {
    assert.equal(pgrepFlBlockReason(command), null, `should allow: ${JSON.stringify(command)}`);
  }
});

test('the refusal names the matched segment (at most 80 characters), the fixes, and the escape', () => {
  const reason = pgrepFlBlockReason('pgrep -fl mousecrew');
  assert.ok(reason.includes('`pgrep -fl mousecrew`：'), reason);
  assert.ok(reason.includes('pgrep -f <词>'), reason);
  assert.ok(reason.includes('ps -o pid=,lstart=,comm= -p <进程号>'), reason);
  assert.ok(reason.includes('# habit-ok'), reason);
  const long = pgrepFlBlockReason(`pgrep -fl ${'x'.repeat(200)}`);
  const segment = long.slice(1, long.indexOf('`：'));
  assert.ok(Array.from(segment).length <= 80, `segment length ${Array.from(segment).length}`);
});

async function loadExtensions(t, extensionPaths) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-pi-pgrep-guard-'));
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
    additionalExtensionPaths: extensionPaths,
  });
  await loader.reload();
  return { root, piModule, loaded: loader.getExtensions() };
}

test('the Pi loader mounts the guard and blocks bash and background_run before execution', async t => {
  const { loaded } = await loadExtensions(t, [GUARD_EXTENSION]);
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 1);
  const handler = loaded.extensions[0].handlers.get('tool_call')[0];
  assert.ok(handler, 'tool_call handler registered');

  const blocked = await handler({ toolName: 'bash', input: { command: 'pgrep -fl x' } }, {});
  assert.equal(blocked.block, true);
  assert.ok(blocked.reason.includes('pgrep -f <词>'), blocked.reason);
  assert.ok(blocked.reason.includes('ps -o pid=,lstart=,comm= -p <进程号>'), blocked.reason);
  assert.ok(blocked.reason.includes('# habit-ok'), blocked.reason);

  const background = await handler({ toolName: 'background_run', input: { command: 'pgrep -lf pi' } }, {});
  assert.equal(background.block, true);

  assert.equal(await handler({ toolName: 'bash', input: { command: 'pgrep -f x' } }, {}), undefined);
  assert.equal(await handler({ toolName: 'read', input: { path: '/etc/hosts' } }, {}), undefined);
  assert.equal(await handler({ toolName: 'bash', input: {} }, {}), undefined);
});

test('a broken copy of the guard surfaces in the loader errors instead of vanishing', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-pi-pgrep-guard-broken-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const broken = path.join(root, 'pgrepFlGuard.js');
  fs.writeFileSync(broken, 'module.exports = require(\'./does-not-exist\');\n');
  const { loaded } = await loadExtensions(t, [broken]);
  assert.notEqual(loaded.errors.length, 0, 'a broken extension must be reported');
});

test('mounted ahead of approval: the guard blocks pgrep -fl without one approval card', async t => {
  const { root, piModule, loaded } = await loadExtensions(t, [GUARD_EXTENSION, APPROVAL_EXTENSION]);
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 2);

  const runner = new piModule.ExtensionRunner(loaded.extensions, loaded.runtime, root, null, null);
  runner.bindCore(
    {
      getAllTools: () => [
        { name: 'bash', description: 'Run shell', sourceInfo: { source: 'builtin' } },
      ],
    },
    {
      getModel: () => null,
      getScopedModels: () => [],
      isIdle: () => true,
      isProjectTrusted: () => false,
      getSignal: () => undefined,
      abort: () => {},
      hasPendingMessages: () => false,
      shutdown: () => {},
      getContextUsage: () => null,
      compact: async () => ({}),
      getSystemPrompt: () => '',
      executeTool: async () => ({}),
    },
  );
  let selectCalls = 0;
  runner.setUIContext({
    select: async () => {
      selectCalls += 1;
      return 'Allow once';
    },
  });
  loaded.runtime.flagValues.set('mousecrew-approval-policy', JSON.stringify({
    safeTools: [],
    mcpServers: [],
    mcpExtension: 'mcp',
    backgroundExtension: 'background',
    bashDescriptionExtension: 'bashDescription',
    webExtension: 'web',
    washDirs: null,
  }));

  const blocked = await runner.emitToolCall({ toolName: 'bash', input: { command: 'pgrep -fl x' } });
  assert.equal(blocked.block, true);
  assert.ok(blocked.reason.includes('# habit-ok'), blocked.reason);
  assert.equal(selectCalls, 0, 'approval must never show a card for a blocked pgrep -fl');

  const allowed = await runner.emitToolCall({ toolName: 'bash', input: { command: 'ls' } });
  assert.equal(allowed, undefined);
  assert.equal(selectCalls, 1, 'an ordinary command still goes through approval');
});
