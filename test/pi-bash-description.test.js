const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const extensionPath = path.resolve(__dirname, '../kit/pi/bashDescription.js');
// 装 Windows 的那几套用：一律装回真平台，别按「前一套装过的」restore（会留成 win32）
const REAL_PLATFORM = process.platform;
// 同理：一律装回真 Loader（按「上一套装过的」restore 会把 mock 漏给后面的测试）
const REAL_LOAD = Module._load;

test('bash description preserves normalized shell settings and strips itself before execution', async (t) => {
  const sdkUrl = pathToFileURL(path.resolve(__dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js')).href;
  const { SettingsManager } = await import(sdkUrl);
  let executed;
  const local = {
    name: 'bash',
    description: 'Run shell command',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string' }, timeout: { type: 'number' } },
      required: ['command'],
    },
    execute: async (...args) => {
      executed = args;
      return { content: [{ type: 'text', text: 'ok' }] };
    },
  };
  const originalLoad = Module._load;
  const bashOptions = [];
  Module._load = function load(request, parent, isMain) {
    if (request === '@earendil-works/pi-coding-agent') {
      return {
        createBashTool: (cwd, options) => {
          assert.equal(cwd, process.cwd());
          bashOptions.push(options);
          return local;
        },
        SettingsManager,
      };
    }
    return REAL_LOAD.call(this, request, parent, isMain);
  };
  t.after(() => {
    Module._load = REAL_LOAD;
    delete require.cache[extensionPath];
  });
  delete require.cache[extensionPath];
  const bashDescription = require(extensionPath);
  let registered;
  let sessionStart;
  // A file URL must name an absolute path on this host; Windows has no /bin/bash.
  const shellPath = process.platform === 'win32'
    ? path.join(path.parse(process.cwd()).root, 'Program Files', 'Git', 'bin', 'bash.exe')
    : '/bin/bash';
  let settings = {
    shellCommandPrefix: 'export MC_PREFIX_SEEN=1;',
    shellPath: pathToFileURL(shellPath).href,
  };
  const handlers = {};
  bashDescription({
    on: (event, handler) => { handlers[event] = handler; },
    getSettings: () => settings,
    registerTool: tool => { registered = tool; },
  });
  sessionStart = handlers.session_start;
  assert.equal(typeof handlers.tool_call, 'function');
  assert.equal(registered, undefined);
  sessionStart();

  assert.deepEqual(bashOptions[0], {
    commandPrefix: 'export MC_PREFIX_SEEN=1;',
    shellPath,
  });
  settings = {
    shellCommandPrefix: 'export MC_PREFIX_SEEN=2;',
    shellPath: '~/audit-shell',
  };
  sessionStart();
  assert.deepEqual(bashOptions[1], {
    commandPrefix: 'export MC_PREFIX_SEEN=2;',
    shellPath: path.join(os.homedir(), 'audit-shell'),
  });
  assert.equal(registered.name, 'bash');
  assert.deepEqual(registered.parameters.required, ['command']);
  assert.equal(registered.parameters.properties.description.type, 'string');
  assert.equal(registered.parameters.required.includes('description'), false);
  assert.match(registered.parameters.properties.description.description, /language.*user/i);

  const signal = new AbortController().signal;
  const onUpdate = () => {};
  const ctx = { cwd: '/tmp/active-window', env: { PI_SESSION_ID: 'session-one' } };
  const result = await registered.execute('tool-1', {
    command: 'printf ok', timeout: 1000, description: 'Print the test marker',
  }, signal, onUpdate, ctx);
  assert.deepEqual(result, { content: [{ type: 'text', text: 'ok' }] });
  assert.deepEqual(executed, [
    'tool-1', { command: 'printf ok', timeout: 1000 }, signal, onUpdate, ctx,
  ]);
});

// Windows 上超界限的 bash：起之前就拒，回模型 657 那句原文；Mac / Linux 一个字不变。
async function platformAdapter(t, platform) {
  const sdkUrl = pathToFileURL(path.resolve(__dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js')).href;
  const { SettingsManager } = await import(sdkUrl);
  let executed = 0;
  const shellTool = {
    name: 'bash',
    label: 'Bash',
    description: 'Execute a bash command in the current working directory.',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    execute: async () => {
      executed += 1;
      return { content: [{ type: 'text', text: 'ran' }] };
    },
  };
  Module._load = function load(request, parent, isMain) {
    if (request === '@earendil-works/pi-coding-agent') {
      return { createBashTool: () => shellTool, SettingsManager };
    }
    return REAL_LOAD.call(this, request, parent, isMain);
  };
  t.after(() => {
    Module._load = REAL_LOAD;
    delete require.cache[extensionPath];
    Object.defineProperty(process, 'platform', { value: REAL_PLATFORM });
  });
  Object.defineProperty(process, 'platform', { value: platform });
  delete require.cache[extensionPath];
  const bashDescription = require(extensionPath);
  let settings = { shellCommandPrefix: '', shellPath: '' };
  const handlers = {};
  let registered;
  const mount = () => {
    bashDescription({
      on: (event, handler) => { handlers[event] = handler; },
      getSettings: () => settings,
      registerTool: tool => { registered = tool; },
    });
    handlers.session_start();
  };
  mount();
  return {
    registered,
    executed: () => executed,
    setPrefix: value => { settings = { ...settings, shellCommandPrefix: value }; mount(); },
    call: (input, toolName = 'bash') => handlers.tool_call({ toolName, input }),
  };
}

const LIMIT = require('../kit/core/background/WindowsCommand').maxLength;
const WINDOWS_SENTENCE = `Windows 上一条命令最长 ${LIMIT} 个字符，长的写进脚本文件再跑`;

test('Windows refuses an oversized bash command before it starts, in 657 wording', async (t) => {
  const adapter = await platformAdapter(t, 'win32');
  assert.equal(typeof adapter.registered, 'object');
  assert.equal(await adapter.call({ command: 'a'.repeat(LIMIT) }), undefined, 'N 照放');
  assert.deepEqual(await adapter.call({ command: 'a'.repeat(LIMIT + 1) }),
    { block: true, reason: WINDOWS_SENTENCE });
  assert.deepEqual(await adapter.call({ command: 'a'.repeat(10087) }),
    { block: true, reason: WINDOWS_SENTENCE });
  // 前缀 + 换行 + 命令 整串量
  adapter.setPrefix('export A=1;');
  const prefix = 'export A=1;';
  assert.equal(await adapter.call({ command: 'a'.repeat(LIMIT - prefix.length - 1) }), undefined);
  assert.deepEqual(await adapter.call({ command: 'a'.repeat(LIMIT - prefix.length) }),
    { block: true, reason: WINDOWS_SENTENCE });
  // 别的工具、没有命令的，都不管
  assert.equal(await adapter.call({ command: 'a'.repeat(20000) }, 'background_run'), undefined);
  assert.equal(await adapter.call({}), undefined);
});

test('Windows appends the limit sentence to the bash description; Mac keeps it exactly as pi wrote it', async (t) => {
  const windows = await platformAdapter(t, 'win32');
  assert.match(windows.registered.description, new RegExp(`${LIMIT} characters on Windows`));
  assert.ok(windows.registered.description.startsWith('Execute a bash command'));

  const mac = await platformAdapter(t, 'darwin');
  assert.equal(mac.registered.description, 'Execute a bash command in the current working directory.');
  assert.equal(await mac.call({ command: 'a'.repeat(10087) }), undefined, 'Mac 上多长都不拦');
});

// 超界限那一条：被拒的那一下，底层 bash 一次都没被调起来（不是起了再拦）。
test('a refused command never reaches the underlying bash tool', async (t) => {
  const adapter = await platformAdapter(t, 'win32');
  const neverMark = path.join(os.tmpdir(), 'mou751-never.mark');
  fs.rmSync(neverMark, { force: true });
  const blocked = await adapter.call({
    command: `printf ran > '${neverMark}';${'#'.repeat(LIMIT + 1)}`,
  });
  assert.deepEqual(blocked, { block: true, reason: WINDOWS_SENTENCE });
  assert.equal(adapter.executed(), 0, 'the tool must not be executed');
  assert.equal(fs.existsSync(neverMark), false);
  await adapter.registered.execute('id', { command: 'printf ok', description: 'x' });
  assert.equal(adapter.executed(), 1, 'under the limit still goes to the tool');
  fs.rmSync(neverMark, { force: true });
});

// Windows 测试机真跑这一格：正好 N 字照跑、结束标记在；N+1 和 10087 起都没起，标记文件没出来。
// 同时把「按 .length 正好 N、大半是中文」那格顺手量掉（合同里我没核过的那条）。
const windowsLive = { skip: process.platform !== 'win32' ? 'Windows only' : false };

function padTo(base, length) {
  assert.ok(base.length <= length, `${base.length} > ${length}`);
  return base + '\u0023'.repeat(length - base.length);
}

// 四条现场命令的写法：前面一段输出，`: ` 起头补 # 到正好 length（# 是注释），
// 换行后把结束标记分两段拼着打（C-005）。
const LIVE_MARK = 'DONE-751-';
const LIVE_TAIL = 'END';
const liveEndPrint = `printf '%s' '${LIVE_MARK}';printf '%s' '${LIVE_TAIL}'`;
function liveCommand(preamble, length) {
  return `${padTo(`${preamble} : `, length - liveEndPrint.length - 1)}\n${liveEndPrint}`;
}

test('the live shape really prints the marker, and a truncated copy really loses it', { skip: process.platform === 'win32' ? 'Mac side of C-005' : false }, () => {
  const full = liveCommand(`printf '%s\\n' payload;`, LIMIT);
  assert.equal(full.length, LIMIT);
  const out = execFileSync('/bin/bash', ['-c', full], { encoding: 'utf8' }).replace(/\s+$/, '');
  assert.ok(out.endsWith(`${LIVE_MARK}${LIVE_TAIL}`), JSON.stringify(out.slice(-40)));
  const cut = full.slice(0, -20);
  // 截掉末尾 20 个字以后 shell 会报语法错（退非 0），输出里没有整条标记
  let lost;
  try {
    lost = execFileSync('/bin/bash', ['-c', cut], { encoding: 'utf8' });
  } catch (error) {
    lost = String(error.stdout ?? '');
  }
  lost = lost.replace(/\s+$/, '');
  assert.ok(!lost.includes(`${LIVE_MARK}${LIVE_TAIL}`), JSON.stringify(lost.slice(-40)));
});

test('Windows live: exactly the limit runs whole; over the limit never starts', windowsLive, async (t) => {
  const sdkUrl = pathToFileURL(path.resolve(__dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js')).href;
  const piModule = await import(sdkUrl);
  const root = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMP || os.tmpdir(), 'mou751-live-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // 真加载器、真扩展：kit/pi 底下不装依赖（车道检出没有根 node_modules），
  // 只把 SDK 的解析按路径给过去（同先例 test/pi-pgrep-fl-guard.test.js 的装载法）。
  Module._load = (request, parent, isMain) => (request === '@earendil-works/pi-coding-agent'
    ? piModule : REAL_LOAD.call(Module, request, parent, isMain));
  t.after(() => { Module._load = REAL_LOAD; delete require.cache[extensionPath]; });
  // 装载走真加载器（同上那套），工具执行这一半另起一份桩把 registerTool 接出来 ——
  // 加载器里的会话没真起来，session_start 里的动作在那边调不了。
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
    additionalExtensionPaths: [extensionPath],
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, [], 'the real loader mounts this adapter');
  const blockHandler = loaded.extensions[0].handlers.get('tool_call')[0];
  const handlers = { tool_call: blockHandler };
  let registered;
  delete require.cache[extensionPath];
  require(extensionPath)({
    on: (event, handler) => { handlers[event] = handler; },
    getSettings: () => ({}),
    registerTool: tool => { registered = tool; },
  });
  handlers.session_start();
  const ctx = {
    cwd: root,
    model: null,
    thinkingLevel: null,
    sessionManager: { getSessionId: () => 'mou751-live', getSessionFile: () => undefined },
  };
  // 四格都走同一条路：先由真加载器经 ExtensionRunner 判拦不拦，没拦才交给 bash 去跑（C-006）
  const runner = new piModule.ExtensionRunner(loaded.extensions, loaded.runtime, root, null, null);
  runner.bindCore(
    {
      getAllTools: () => [{ name: 'bash', description: 'Run shell', sourceInfo: { source: 'builtin' } }],
      getSettings: () => piModule.SettingsManager.inMemory({}),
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
  const step = async (command) => {
    const blocked = await runner.emitToolCall({ toolName: 'bash', input: { command } });
    if (blocked?.block) return { blocked };
    return { result: await registered.execute('mou751', { command, description: 'live check' }, undefined, () => {}, ctx) };
  };
  const run = command => step(command).then(r => r.result);

  const started = path.join(root, 'started.mark');
  // 和 Mac 侧那条用同一写法：补到正好 N 字的 # 是注释（会吃掉同行后面的东西），
  // 所以换行、把结束标记分两段拼着打，收在命令最末尾 —— 截掉后半截标记就没了。
  const end = `${LIVE_MARK}${LIVE_TAIL}`;
  const endPrint = liveEndPrint;
  const sameShape = liveCommand(`printf started > '${started}'; printf '%s\\n' payload;`, LIMIT);
  assert.equal(sameShape.length, LIMIT);
  const under = await run(sameShape);
  assert.equal(under.isError ?? false, false, JSON.stringify(under).slice(0, 200));
  assert.match(JSON.stringify(under.content), new RegExp(end));
  assert.equal(fs.readFileSync(started, 'utf8'), 'started');

  for (const [label, length, mark] of [
    ['limit+1', LIMIT + 1, path.join(root, 'over.mark')],
    ['10087', 10087, path.join(root, 'long.mark')],
  ]) {
    const command = liveCommand(`printf x > '${mark}';`, length);
    assert.equal(command.length, length);
    const refused = await step(command);
    assert.equal(fs.existsSync(mark), false, `${label}: the command must never start`);
    assert.equal(refused.blocked?.block, true, label);
    assert.equal(refused.blocked.reason, WINDOWS_SENTENCE, label);
  }

  // 中文贴着 N 字：整条过（合同里「我没核过」那一格）
  const cjkMark = path.join(root, 'cjk.mark');
  const cjkHead = `printf '%s' '`;
  const cjkTail = `' > '${cjkMark}'`;
  const fill = LIMIT - cjkHead.length - cjkTail.length;
  const cjk = cjkHead + '中'.repeat(fill) + cjkTail;
  assert.equal(cjk.length, LIMIT);
  const cjkResult = await run(cjk);
  assert.equal(cjkResult.isError ?? false, false, JSON.stringify(cjkResult).slice(0, 300));
  assert.equal(fs.readFileSync(cjkMark, 'utf8'), '中'.repeat(fill));
});

// 真加载器把两份扩展都装上、走 ExtensionRunner：超界限那条拒、审批一次没问、核心一次没执行；
// 正好 N 字的照放、走审批、交给核心执行（要交的 1/2/3 一起在这里开口）。
test('mounted through the real loader with approval: refused before approval, exactly N passes through', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-pi-bash-limit-runner-'));
  const piPath = path.resolve(__dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js');
  const piModule = await import(pathToFileURL(piPath).href);
  Module._load = (request, parent, isMain) => (request === '@earendil-works/pi-coding-agent'
    ? piModule : REAL_LOAD.call(Module, request, parent, isMain));
  t.after(() => {
    Module._load = REAL_LOAD;
    delete require.cache[extensionPath];
    fs.rmSync(root, { recursive: true, force: true });
    Object.defineProperty(process, 'platform', { value: REAL_PLATFORM });
  });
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
    additionalExtensionPaths: [extensionPath, path.resolve(__dirname, '../kit/pi/approval.js')],
  });
  // 装载按真平台走（pi 的加载器拿 platform 拼路径），装好再装成 Windows 发工具调用
  await loader.reload();
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);

  const runner = new piModule.ExtensionRunner(loaded.extensions, loaded.runtime, root, null, null);
  runner.bindCore(
    {
      getAllTools: () => [{ name: 'bash', description: 'Run shell', sourceInfo: { source: 'builtin' } }],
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
  runner.setUIContext({ select: async () => { selectCalls += 1; return 'Allow once'; } });
  loaded.runtime.flagValues.set('mousecrew-approval-policy', JSON.stringify({
    safeTools: [],
    mcpServers: [],
    mcpExtension: 'mcp',
    backgroundExtension: 'background',
    bashDescriptionExtension: 'bashDescription',
    webExtension: 'web',
    washDirs: null,
  }));

  const refused = await runner.emitToolCall({ toolName: 'bash', input: { command: 'a'.repeat(LIMIT + 1) } });
  assert.equal(refused.block, true);
  assert.equal(refused.reason, WINDOWS_SENTENCE);
  assert.equal(selectCalls, 0, 'no approval card for a refused oversized command');

  const allowed = await runner.emitToolCall({ toolName: 'bash', input: { command: 'a'.repeat(LIMIT) } });
  assert.equal(allowed, undefined);
  assert.equal(selectCalls, 1, 'exactly N still goes through approval');
});
