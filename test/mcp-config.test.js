const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const KimiCu = require('../src/lib/KimiCu');
const McpConfig = require('../src/lib/McpConfig');
const { MEMORY_TOOL_NAMES } = McpConfig;
const { PI_APPROVAL_POLICY } = require('../src/lib/pi-approval-policy');
const assertPrivateFile = require('./assert-private-file');
const { skipOnWindows } = require('./posix-only');

const skipUnlessWindows = reason => (process.platform === 'win32' ? false : reason);
const homes = (home, account) => ({ env: { HOME: home, USERPROFILE: home }, accountHome: () => account });

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-mcp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workDir = path.join(root, 'project');
  const claudeHome = path.join(root, 'claude-home');
  const kimiExecutable = path.join(root, 'kimi-cu');
  fs.mkdirSync(workDir);
  fs.mkdirSync(claudeHome);
  fs.writeFileSync(kimiExecutable, '#!/bin/sh\n');
  fs.chmodSync(kimiExecutable, 0o700);
  const userConfig = {
    mcpServers: { user: { command: '/usr/bin/true', args: ['user'] } },
    projects: {
      [fs.realpathSync(workDir)]: {
        mcpServers: { local: { command: '/usr/bin/true', args: ['local'] } },
      },
    },
  };
  writeJson(path.join(claudeHome, '.claude.json'), userConfig);
  writeJson(path.join(workDir, '.mcp.json'), {
    mcpServers: { project: { command: '/usr/bin/true', args: ['project'] } },
  });
  return {
    cfg: {
      id: 'window-a', workDir, claudeHome, claudeHomeExplicit: true,
      localMcp: true, kimiCu: true,
    },
    userConfig,
    kimiCu: new KimiCu(kimiExecutable, { env: {} }),
    kimiExecutable,
  };
}

test('local MCP off denies every Claude source and gives Pi an exclusive empty config', (t) => {
  const { cfg, kimiCu } = fixture(t);
  const materializer = new McpConfig({ ...cfg, localMcp: false, kimiCu: false }, { kimiCu });
  const claude = materializer.claude().args;
  assert.equal(claude.includes('--mcp-config'), false);
  const settings = JSON.parse(claude[claude.indexOf('--settings') + 1]);
  assert.deepEqual(settings.deniedMcpServers.map(({ serverName }) => serverName).sort(), [
    'local', 'project', 'user',
  ]);
  assert.deepEqual([...settings.disabledMcpjsonServers].sort(), ['local', 'project', 'user']);

  const pi = materializer.pi();
  assert.deepEqual(JSON.parse(fs.readFileSync(pi.path, 'utf8')), {
    settings: { approveTools: false, toolPrefix: 'server', scriptMode: false },
    mcpServers: {},
  });
  assertPrivateFile(pi.path, () => assert.equal(fs.statSync(pi.path).mode & 0o777, 0o600));
});

test('installed KimiCU is injected once while Pi receives all three Claude MCP scopes', (t) => {
  const { cfg, kimiCu, kimiExecutable } = fixture(t);
  const materializer = new McpConfig(cfg, { kimiCu });
  const claude = materializer.claude().args;
  const claudeConfig = JSON.parse(fs.readFileSync(claude[claude.indexOf('--mcp-config') + 1], 'utf8'));
  assert.deepEqual(claudeConfig, {
    mcpServers: { 'kimi-cu': { command: kimiExecutable, args: ['mcp'] } },
  });
  assert.equal(claude.includes('--settings'), false);

  const pi = materializer.pi();
  const piConfig = JSON.parse(fs.readFileSync(pi.path, 'utf8'));
  assert.deepEqual(piConfig.settings, {
    approveTools: false, toolPrefix: 'server', scriptMode: false,
  });
  assert.deepEqual(Object.keys(piConfig.mcpServers).sort(), ['kimi-cu', 'local', 'project', 'user']);
  assert.deepEqual(piConfig.mcpServers['kimi-cu'], {
    command: kimiExecutable, args: ['mcp'], directTools: true, approveTools: false,
  });
  assert.deepEqual(pi.serverNames.sort(), ['kimi-cu', 'local', 'project', 'user']);
});

test('an existing KimiCU definition wins without duplicate injection', (t) => {
  const { cfg, kimiCu, kimiExecutable, userConfig } = fixture(t);
  userConfig.mcpServers.desktop = { command: kimiExecutable, args: ['mcp'] };
  writeJson(path.join(cfg.claudeHome, '.claude.json'), userConfig);
  const materializer = new McpConfig({ ...cfg, localMcp: false }, { kimiCu });

  const claude = materializer.claude().args;
  assert.equal(claude.includes('--mcp-config'), false);
  const settings = JSON.parse(claude[claude.indexOf('--settings') + 1]);
  assert.equal(settings.disabledMcpjsonServers.includes('desktop'), false);

  const piConfig = JSON.parse(fs.readFileSync(materializer.pi().path, 'utf8'));
  assert.deepEqual(Object.keys(piConfig.mcpServers), ['desktop']);
  assert.deepEqual(piConfig.mcpServers.desktop, {
    command: kimiExecutable, args: ['mcp'], directTools: true, approveTools: false,
  });
});

test('a backend outside the account home leaves KimiCU off exactly like a window with kimiCu false', (t) => {
  const { cfg, kimiExecutable, userConfig } = fixture(t);
  userConfig.mcpServers.desktop = { command: kimiExecutable, args: ['mcp'] };
  writeJson(path.join(cfg.claudeHome, '.claude.json'), userConfig);
  const home = path.dirname(cfg.workDir);
  const isolated = new McpConfig(cfg, { kimiCu: new KimiCu(kimiExecutable, homes(home, path.join(home, 'account'))) });
  const windowOff = new McpConfig({ ...cfg, kimiCu: false }, { kimiCu: new KimiCu(kimiExecutable, homes(home, home)) });

  const claude = isolated.claude().args;
  assert.deepEqual(claude, windowOff.claude().args);
  assert.equal(claude.includes('--mcp-config'), false);
  const settings = JSON.parse(claude[claude.indexOf('--settings') + 1]);
  assert.deepEqual(settings.deniedMcpServers, [{ serverName: 'desktop' }]);
  assert.deepEqual(settings.disabledMcpjsonServers, ['desktop']);

  const pi = JSON.parse(fs.readFileSync(isolated.pi().path, 'utf8'));
  assert.deepEqual(pi, JSON.parse(fs.readFileSync(windowOff.pi().path, 'utf8')));
  assert.deepEqual(Object.keys(pi.mcpServers).sort(), ['local', 'project', 'user']);
});

test('a Windows backend with a temporary home and LOCALAPPDATA still keeps a copied kimi-cu off exactly like a window with kimiCu false', (t) => {
  const { cfg, kimiExecutable, userConfig } = fixture(t);
  userConfig.mcpServers['kimi-cu'] = { command: 'C:\\Users\\tina\\AppData\\Local\\Kimi Computer Use\\kimi-cu.exe', args: ['mcp'] };
  writeJson(path.join(cfg.claudeHome, '.claude.json'), userConfig);
  const home = path.dirname(cfg.workDir);
  const kimiCu = new KimiCu(null, {
    platform: 'win32', env: { USERPROFILE: home, LOCALAPPDATA: path.join(home, 'AppData', 'Local') },
    accountHome: () => 'C:\\Users\\tina',
  });
  assert.deepEqual(kimiCu.status(), { installed: false });
  const isolated = new McpConfig(cfg, { kimiCu });
  const windowOff = new McpConfig({ ...cfg, kimiCu: false }, { kimiCu: new KimiCu(kimiExecutable, homes(home, home)) });

  const claude = isolated.claude().args;
  assert.deepEqual(claude, windowOff.claude().args);
  const settings = JSON.parse(claude[claude.indexOf('--settings') + 1]);
  assert.deepEqual(settings.deniedMcpServers, [{ serverName: 'kimi-cu' }]);
  assert.deepEqual(settings.disabledMcpjsonServers, ['kimi-cu']);

  const pi = JSON.parse(fs.readFileSync(isolated.pi().path, 'utf8'));
  assert.deepEqual(pi, JSON.parse(fs.readFileSync(windowOff.pi().path, 'utf8')));
  assert.deepEqual(Object.keys(pi.mcpServers).sort(), ['local', 'project', 'user']);
});

test('a backend in the account home, also through a link to it, still gets KimiCU', (t) => {
  const { cfg, kimiExecutable } = fixture(t);
  const account = path.dirname(cfg.workDir);
  const link = `${account}-link`;
  fs.symlinkSync(account, link, 'junction');
  t.after(() => fs.rmSync(link, { force: true }));
  for (const home of [account, link]) {
    const claude = new McpConfig(cfg, { kimiCu: new KimiCu(kimiExecutable, homes(home, account)) }).claude().args;
    const config = JSON.parse(fs.readFileSync(claude[claude.indexOf('--mcp-config') + 1], 'utf8'));
    assert.deepEqual(Object.keys(config.mcpServers), ['kimi-cu']);
  }
});

test('KimiCU home check: no home means the account home, an unreadable account means off, Windows ignores case and a trailing backslash', () => {
  const unreadable = () => { throw new Error('no account entry'); };
  assert.equal(new KimiCu(null, { env: {}, accountHome: unreadable }).inAccountHome(), true);
  assert.equal(new KimiCu(null, { ...homes('/somewhere', '/somewhere'), accountHome: unreadable }).inAccountHome(), false);
  const windows = (home) => new KimiCu(null, { platform: 'win32', env: { USERPROFILE: home }, accountHome: () => 'c:\\users\\tina' });
  assert.equal(windows('C:\\Users\\Tina').inAccountHome(), true);
  assert.equal(windows('C:\\Users\\Tina\\').inAccountHome(), true);
  assert.equal(windows('C:\\Users\\Tina\\fake-home').inAccountHome(), false);
});

test('by default the account home ignores HOME and USERPROFILE, so a temporary home turns KimiCU off', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-kimi-home-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = `
    const KimiCu = require(${JSON.stringify(require.resolve('../src/lib/KimiCu'))});
    const account = require('node:os').userInfo().homedir;
    process.stdout.write(JSON.stringify({ inAccountHome: new KimiCu().inAccountHome(), accountIsHome: account === ${JSON.stringify(root)} }));
  `;
  const child = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, HOME: root, USERPROFILE: root }, encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(child), { inAccountHome: false, accountIsHome: false });
  const account = os.userInfo().homedir;
  assert.equal(new KimiCu(null, { env: { HOME: account, USERPROFILE: account } }).inAccountHome(), true);
});

test('KimiCU detection requires an executable at the configured path', { skip: skipOnWindows('src/lib/KimiCu.js 判可执行用 fs.accessSync X_OK；Windows 上 X_OK 只看在不在，chmod 变不出「不可执行」') }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-kimi-status-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const executable = path.join(root, 'kimi-cu');
  const kimiCu = new KimiCu(executable);
  assert.deepEqual(kimiCu.status(), { installed: false });
  fs.writeFileSync(executable, 'not executable');
  assert.deepEqual(kimiCu.status(), { installed: false });
  fs.chmodSync(executable, 0o700);
  assert.deepEqual(kimiCu.status(), { installed: true });
});

test('Windows KimiCU candidates are the two official directories and the two path variables', () => {
  const local = 'C:\\Users\\tina\\AppData\\Local';
  const kimiCu = new KimiCu(null, { platform: 'win32', env: { LOCALAPPDATA: local } });
  assert.deepEqual(kimiCu.candidates(), [
    path.win32.join(local, 'Kimi Computer Use', 'kimi-cu.exe'),
    path.win32.join(local, 'KimiCU', 'kimi-cu.exe'),
  ]);
  assert.deepEqual(new KimiCu(null, { platform: 'win32', env: {
    KIMI_CU_WINDOWS_EXE: 'D:\\KimiCU\\kimi-cu.exe',
    KIMI_CU_WINDOWS_HOME: 'D:\\Kimi Home',
    LOCALAPPDATA: local,
  } }).candidates().slice(0, 2), [
    'D:\\KimiCU\\kimi-cu.exe',
    'D:\\Kimi Home\\kimi-cu.exe',
  ]);
  assert.equal(kimiCu.matches('c:\\users\\TINA\\appdata\\local\\kimi computer use\\KIMI-CU.EXE'), true);
  assert.equal(kimiCu.matches('C:\\Users\\tina\\AppData\\Local\\KimiCU\\kimi-cu.exe'), true);
  assert.equal(kimiCu.matches('C:\\Tools\\kimi-cu.exe'), false);
  assert.equal(new KimiCu(null, { platform: 'win32', env: { KIMI_CU_WINDOWS_HOME: 'D:\\Kimi Home' } })
    .matches('d:\\kimi home\\KIMI-CU.exe'), true);
});

test('KimiCU on Linux is never installed and never injected', (t) => {
  const { cfg } = fixture(t);
  const kimiCu = new KimiCu(null, { platform: 'linux', env: {} });
  assert.deepEqual(kimiCu.candidates(), []);
  assert.deepEqual(kimiCu.status(), { installed: false });
  const materializer = new McpConfig({ ...cfg, localMcp: false }, { kimiCu });
  assert.equal(materializer.claude().args.includes('--mcp-config'), false);
  assert.deepEqual(materializer.pi().serverNames, []);
});

test('Windows KimiCU detection follows the installed directory and the path variables', { skip: skipUnlessWindows('认的是 %LOCALAPPDATA% 下面两个真目录和 Windows 上的大小写，Mac / Linux 上造不出来') }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-kimi-win-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const oldDir = path.join(root, 'KimiCU'), newDir = path.join(root, 'Kimi Computer Use');
  const homeDir = path.join(root, 'Kimi Home');
  const kimiCu = new KimiCu(null, { platform: 'win32', env: { LOCALAPPDATA: root } });
  assert.deepEqual(kimiCu.status(), { installed: false });

  fs.mkdirSync(oldDir);
  fs.writeFileSync(path.join(oldDir, 'kimi-cu.exe'), '');
  assert.deepEqual(kimiCu.status(), { installed: true });
  assert.equal(kimiCu.executable, path.join(oldDir, 'kimi-cu.exe'));

  fs.mkdirSync(newDir);
  fs.writeFileSync(path.join(newDir, 'kimi-cu.exe'), '');
  assert.equal(kimiCu.executable, path.join(newDir, 'kimi-cu.exe'));

  fs.mkdirSync(homeDir);
  fs.writeFileSync(path.join(homeDir, 'kimi-cu.exe'), '');
  const viaHome = new KimiCu(null, { platform: 'win32', env: { LOCALAPPDATA: root, KIMI_CU_WINDOWS_HOME: homeDir } });
  assert.equal(viaHome.executable, path.join(homeDir, 'kimi-cu.exe'));
});

test('Windows injection reuses the user definition from either install directory', { skip: skipUnlessWindows('要比的是 Windows 上两个真目录和大小写') }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-kimi-win-dup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const oldDir = path.join(root, 'KimiCU'), newDir = path.join(root, 'Kimi Computer Use');
  fs.mkdirSync(oldDir);
  fs.mkdirSync(newDir);
  fs.writeFileSync(path.join(oldDir, 'kimi-cu.exe'), '');
  fs.writeFileSync(path.join(newDir, 'kimi-cu.exe'), '');
  const kimiCu = new KimiCu(null, { platform: 'win32', env: { LOCALAPPDATA: root } });
  assert.equal(kimiCu.executable, path.join(newDir, 'kimi-cu.exe'));

  const { cfg, userConfig } = fixture(t);
  userConfig.mcpServers.desktop = { command: path.join(oldDir, 'KIMI-CU.EXE'), args: ['mcp'] };
  writeJson(path.join(cfg.claudeHome, '.claude.json'), userConfig);
  const materializer = new McpConfig({ ...cfg, localMcp: false }, { kimiCu });

  assert.equal(materializer.claude().args.includes('--mcp-config'), false);
  const piConfig = JSON.parse(fs.readFileSync(materializer.pi().path, 'utf8'));
  assert.deepEqual(Object.keys(piConfig.mcpServers), ['desktop']);
  assert.deepEqual(piConfig.mcpServers.desktop, {
    command: path.join(oldDir, 'KIMI-CU.EXE'), args: ['mcp'], directTools: true, approveTools: false,
  });
});

test('App context injects authenticated browser, image, reply-attachment, crew, and todo MCPs without secret argv', (t) => {
  const { cfg, kimiCu } = fixture(t);
  const token = 'scoped-browser-token-not-for-argv';
  const serverToken = 'full-server-token-not-for-mcp';
  const tokenFile = path.join(path.dirname(cfg.workDir), 'auth.json');
  fs.writeFileSync(tokenFile, `${JSON.stringify({ token: serverToken })}\n`, { mode: 0o600 });
  const configDirectory = path.join(path.dirname(cfg.workDir), 'data', 'mcp', 'app-process');
  const materializer = new McpConfig({
    ...cfg,
    kimiCu: false,
    browserMcp: { url: 'http://127.0.0.1:4567/mcp/browser', tokenFile },
    imageMcp: { url: 'http://127.0.0.1:4567/mcp/image', tokenFile },
    replyAttachmentMcp: { url: 'http://127.0.0.1:4567/mcp/reply-attachment', tokenFile },
    crewMcp: { url: 'http://127.0.0.1:4567/mcp/crew', tokenFile },
    todoMcp: { url: 'http://127.0.0.1:4567/mcp/todo', tokenFile },
  }, { kimiCu, processAccess: { token, configDirectory } });

  const claude = materializer.claude();
  assert.equal(JSON.stringify(claude.args).includes(token), false);
  const claudePath = claude.args[claude.args.indexOf('--mcp-config') + 1];
  const claudeConfig = JSON.parse(fs.readFileSync(claudePath, 'utf8'));
  assert.equal(JSON.stringify(claudeConfig).includes(serverToken), false);
  assert.deepEqual(claudeConfig.mcpServers.mousecrew_browser, {
    type: 'http',
    url: 'http://127.0.0.1:4567/mcp/browser',
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Mousecrew-Agent': 'window-a',
    },
  });
  assert.deepEqual(claudeConfig.mcpServers.mousecrew_image, {
    type: 'http',
    url: 'http://127.0.0.1:4567/mcp/image',
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Mousecrew-Agent': 'window-a',
    },
  });
  assert.deepEqual(claudeConfig.mcpServers.mousecrew_reply_attachment, {
    type: 'http',
    url: 'http://127.0.0.1:4567/mcp/reply-attachment',
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Mousecrew-Agent': 'window-a',
    },
  });
  assert.deepEqual(claudeConfig.mcpServers.mousecrew_crew, {
    type: 'http',
    url: 'http://127.0.0.1:4567/mcp/crew',
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Mousecrew-Agent': 'window-a',
    },
  });
  assert.deepEqual(claudeConfig.mcpServers.mousecrew_todo, {
    type: 'http',
    url: 'http://127.0.0.1:4567/mcp/todo',
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Mousecrew-Agent': 'window-a',
    },
  });
  assertPrivateFile(claudePath, () => assert.equal(fs.statSync(claudePath).mode & 0o777, 0o600));
  const claudeSettings = JSON.parse(claude.args[claude.args.indexOf('--settings') + 1]);
  assert.equal(McpConfig.CREW_TOOL_NAMES.includes('order_restart_done'), true);
  assert.equal(McpConfig.CREW_TOOL_NAMES.includes('thread_ask'), true);
  assert.equal(McpConfig.CREW_TOOL_NAMES.includes('thread_close'), true);
  assert.equal(McpConfig.CREW_TOOL_NAMES.includes('report_done'), true);
  assert.equal(McpConfig.CREW_TOOL_NAMES.includes('main_window_message'), true);
  assert.equal(McpConfig.CREW_TOOL_NAMES.includes('thread_check'), false);
  for (const tool of ['thread_promote', 'thread_demote', 'thread_start', 'thread_tick', 'thread_done']) {
    assert.equal(McpConfig.CREW_TOOL_NAMES.includes(tool), true, tool);
  }
  assert.equal(McpConfig.CREW_TOOL_NAMES.includes('project_list'), true);
  assert.equal(McpConfig.CREW_TOOL_NAMES.includes('project_create'), true);
  assert.equal(McpConfig.CREW_TOOL_NAMES.includes('project_add_repo'), true);
  assert.deepEqual(claudeSettings.permissions.allow, [
    'mcp__mousecrew_browser__snapshot',
    'mcp__mousecrew_browser__screenshot',
    'mcp__mousecrew_browser__state',
    'mcp__mousecrew_reply_attachment__attach_reply_file',
    ...McpConfig.CREW_TOOL_NAMES.map((tool) => `mcp__mousecrew_crew__${tool}`),
    'mcp__mousecrew_todo__todo_list',
  ]);

  const pi = materializer.pi();
  assert.equal(JSON.stringify(['--mcp-config', pi.path]).includes(token), false);
  const piConfig = JSON.parse(fs.readFileSync(pi.path, 'utf8'));
  const appServers = [
    'mousecrew_browser', 'mousecrew_crew', 'mousecrew_image', 'mousecrew_reply_attachment', 'mousecrew_todo',
  ];
  assert.deepEqual(pi.appServerNames.toSorted(), appServers);
  assert.deepEqual(pi.serverNames.filter(name => name.startsWith('mousecrew_')).toSorted(), appServers);
  for (const name of appServers) {
    const { searchKeywords, ...definition } = piConfig.mcpServers[name];
    assert.deepEqual(definition, {
      ...claudeConfig.mcpServers[name], directTools: false, lifecycle: 'eager',
    }, `${name} must be an eager proxy`);
    if (name !== 'mousecrew_crew') assert.equal(searchKeywords, undefined);
    else {
      assert.deepEqual(Object.keys(searchKeywords).sort(), [...McpConfig.CREW_TOOL_NAMES].sort());
      for (const [tool, terms] of Object.entries(searchKeywords)) {
        assert.ok(terms.some(term => /\p{Script=Han}/u.test(term)), `${tool} has no Chinese keyword`);
      }
    }
  }
  assertPrivateFile(pi.path, () => assert.equal(fs.statSync(pi.path).mode & 0o777, 0o600));
});

test('the production Pi approval policy lists both memory tools', () => {
  assert.deepStrictEqual(PI_APPROVAL_POLICY.safeMcpTools.mousecrew_memory, MEMORY_TOOL_NAMES);
});

// 工作区两个开关 × Claude / Pi × 窗口 / 预写分叉，一格一条断言。
// 预写分叉只可能有 memory_search。
for (const [library, recall, windowTools, prewriteTools] of [
  [true, true, ['memory_add', 'memory_search'], ['memory_search']],
  [false, true, ['memory_search'], ['memory_search']],
  [true, false, ['memory_add'], []],
  [false, false, [], []],
]) {
  test(`memory switches library=${library} recall=${recall}: Claude and Pi mount and allow ${windowTools.join('+') || 'nothing'}`, (t) => {
    const { cfg, kimiCu } = fixture(t);
    const crewMcp = { url: 'http://127.0.0.1:4567/mcp/crew' };
    const processAccess = { token: 'test-process', configDirectory: path.join(cfg.workDir, 'process-mcp', `${library}-${recall}`) };
    const materializer = new McpConfig({ ...cfg, compactKind: 'companion', crewMcp, kimiCu: false,
      memory: { library, recall } }, { kimiCu, processAccess });
    const mcpFrom = (args) => JSON.parse(fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8')).mcpServers;
    const allowFrom = (args) => args.includes('--settings')
      ? (JSON.parse(args[args.indexOf('--settings') + 1]).permissions?.allow || [])
        .filter(tool => tool.startsWith('mcp__mousecrew_memory__'))
        .map(tool => tool.replace('mcp__mousecrew_memory__', ''))
      : [];
    const claude = materializer.claude().args;
    assert.equal(Object.hasOwn(mcpFrom(claude), 'mousecrew_memory'), windowTools.length > 0);
    assert.deepEqual(allowFrom(claude).sort(), [...windowTools].sort());
    const prewrite = materializer.claude({}, true).args;
    assert.equal(Object.hasOwn(mcpFrom(prewrite), 'mousecrew_memory'), prewriteTools.length > 0);
    assert.deepEqual(allowFrom(prewrite).sort(), [...prewriteTools].sort());
    const pi = materializer.pi();
    assert.equal(pi.appServerNames.includes('mousecrew_memory'), windowTools.length > 0);
    assert.equal(pi.serverNames.includes('mousecrew_memory'), windowTools.length > 0);
    const prewritePi = materializer.pi(true);
    assert.equal(prewritePi.appServerNames.includes('mousecrew_memory'), prewriteTools.length > 0);
  });
}

for (const compactKind of ['companion', 'work-companion']) {
  test(`${compactKind}: Claude, Pi and ACP inject both memory tools, handoff prewrite only memory_search`, (t) => {
    const { cfg, kimiCu } = fixture(t);
    const token = 'test-process';
    const crewMcp = { url: 'http://127.0.0.1:4567/mcp/crew' };
    const processAccess = { token, configDirectory: path.join(cfg.workDir, 'process-mcp') };
    const materialize = (kind) => new McpConfig({ ...cfg, compactKind: kind, crewMcp, kimiCu: false }, { kimiCu, processAccess });
    const materializer = materialize(compactKind);
    const mcpFrom = (args) => JSON.parse(fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8')).mcpServers;
    const { args } = materializer.claude();
    const claude = mcpFrom(args).mousecrew_memory;
    assert.deepEqual(claude, { type: 'http', url: 'http://127.0.0.1:4567/mcp/memory',
      headers: { Authorization: `Bearer ${token}`, 'X-Mousecrew-Agent': cfg.id } });
    const { permissions } = JSON.parse(args[args.indexOf('--settings') + 1]);
    for (const tool of ['memory_add', 'memory_search']) assert.ok(permissions.allow.includes(`mcp__mousecrew_memory__${tool}`));
    const pi = materializer.pi();
    assert.ok(pi.appServerNames.includes('mousecrew_memory'));
    const { searchKeywords, ...proxy } = JSON.parse(fs.readFileSync(pi.path, 'utf8')).mcpServers.mousecrew_memory;
    assert.deepEqual(proxy, { ...claude, directTools: false, lifecycle: 'eager' });
    assert.deepEqual(Object.keys(searchKeywords), ['memory_add', 'memory_search']);
    assert.ok(searchKeywords.memory_add.includes('打结'));
    assert.ok(searchKeywords.memory_search.includes('翻绳'));
    const prewritePi = materializer.pi(true);
    assert.ok(prewritePi.appServerNames.includes('mousecrew_memory'));
    assert.deepEqual(JSON.parse(fs.readFileSync(prewritePi.path, 'utf8')).mcpServers.mousecrew_memory,
      { ...claude, directTools: true, approveTools: false });
    const prewriteClaude = materializer.claude({}, true).args;
    assert.deepEqual(mcpFrom(prewriteClaude).mousecrew_memory, claude);
    const prewriteAllow = JSON.parse(prewriteClaude[prewriteClaude.indexOf('--settings') + 1]).permissions.allow;
    assert.ok(prewriteAllow.includes('mcp__mousecrew_memory__memory_search'));
    assert.equal(prewriteAllow.includes('mcp__mousecrew_memory__memory_add'), false);
    assert.deepEqual(materializer.acp().find(({ name }) => name === 'mousecrew_memory'), {
      type: 'http', name: 'mousecrew_memory', url: claude.url,
      headers: Object.entries(claude.headers).map(([name, value]) => ({ name, value })) });
    const work = materialize('work');
    assert.equal(work.acp().some(({ name }) => name === 'mousecrew_memory'), false);
    assert.equal(Object.hasOwn(mcpFrom(work.claude().args), 'mousecrew_memory'), false);
    assert.equal(work.pi().serverNames.includes('mousecrew_memory'), false);
    assert.equal(Object.hasOwn(mcpFrom(work.claude({}, true).args), 'mousecrew_memory'), false);
    assert.equal(work.pi(true).serverNames.includes('mousecrew_memory'), false);
  });
}

test('a process-scoped token replaces the server token and writes outside the workspace', (t) => {
  const { cfg, kimiCu } = fixture(t);
  const serverToken = 'full-server-token-must-not-leak';
  const scopedToken = 'per-process-token';
  const tokenFile = path.join(path.dirname(cfg.workDir), 'auth.json');
  const configDirectory = path.join(path.dirname(cfg.workDir), 'data', 'mcp', 'one-process');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: serverToken }), { mode: 0o600 });
  const materializer = new McpConfig({
    ...cfg, localMcp: false, kimiCu: false,
    crewMcp: { url: 'http://127.0.0.1:4567/mcp/crew', tokenFile },
  }, { kimiCu, processAccess: { token: scopedToken, configDirectory } });

  const claude = materializer.claude();
  const configPath = claude.args[claude.args.indexOf('--mcp-config') + 1];
  const text = fs.readFileSync(configPath, 'utf8');
  assert.equal(configPath.startsWith(configDirectory + path.sep), true);
  assert.equal(configPath.startsWith(cfg.workDir + path.sep), false);
  assert.equal(text.includes(scopedToken), true);
  assert.equal(text.includes(serverToken), false);
  assertPrivateFile(configDirectory, () => assert.equal(fs.statSync(configDirectory).mode & 0o777, 0o700));
  assertPrivateFile(configPath, () => assert.equal(fs.statSync(configPath).mode & 0o777, 0o600));
});

test('App MCP config refuses to fall back to the full server token', (t) => {
  const { cfg, kimiCu } = fixture(t);
  const tokenFile = path.join(path.dirname(cfg.workDir), 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'full-server-token' }), { mode: 0o600 });
  const materializer = new McpConfig({
    ...cfg, localMcp: false, kimiCu: false,
    crewMcp: { url: 'http://127.0.0.1:4567/mcp/crew', tokenFile },
  }, { kimiCu });
  assert.throws(() => materializer.claude(), /process-scoped MCP token is required/);
});

test('without App context the App MCPs are absent from both runner configs', (t) => {
  const { cfg, kimiCu } = fixture(t);
  const materializer = new McpConfig({ ...cfg, kimiCu: false }, { kimiCu });
  const claude = materializer.claude();
  assert.equal(claude.args.includes('--mcp-config'), false);
  const pi = materializer.pi();
  const piConfig = JSON.parse(fs.readFileSync(pi.path, 'utf8'));
  assert.equal(Object.hasOwn(piConfig.mcpServers, 'mousecrew_browser'), false);
  assert.equal(Object.hasOwn(piConfig.mcpServers, 'mousecrew_image'), false);
  assert.equal(Object.hasOwn(piConfig.mcpServers, 'mousecrew_reply_attachment'), false);
  assert.equal(Object.hasOwn(piConfig.mcpServers, 'mousecrew_crew'), false);
  assert.equal(Object.hasOwn(piConfig.mcpServers, 'mousecrew_todo'), false);
});

test('a standalone same-name local browser server still obeys the local MCP switch', (t) => {
  const { cfg, kimiCu } = fixture(t);
  writeJson(path.join(cfg.workDir, '.mcp.json'), {
    mcpServers: { mousecrew_browser: { command: '/usr/bin/true' } },
  });
  const standalone = new McpConfig({
    ...cfg, localMcp: false, kimiCu: false, browserMcp: null,
  }, { kimiCu });
  const claude = standalone.claude().args;
  const settings = JSON.parse(claude[claude.indexOf('--settings') + 1]);
  assert.deepEqual(settings.deniedMcpServers.map(({ serverName }) => serverName).sort(), [
    'local', 'mousecrew_browser', 'user',
  ]);
  assert.deepEqual([...settings.disabledMcpjsonServers].sort(), [
    'local', 'mousecrew_browser', 'user',
  ]);
  const piConfig = JSON.parse(fs.readFileSync(standalone.pi().path, 'utf8'));
  assert.deepEqual(piConfig.mcpServers, {});

  const tokenFile = path.join(path.dirname(cfg.workDir), 'browser-auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'app-browser-token' }), { mode: 0o600 });
  const app = new McpConfig({
    ...cfg,
    localMcp: false,
    kimiCu: false,
    browserMcp: { url: 'http://127.0.0.1:4567/mcp/browser', tokenFile },
  }, {
    kimiCu,
    processAccess: {
      token: 'scoped-app-browser-token',
      configDirectory: path.join(path.dirname(cfg.workDir), 'data', 'mcp', 'browser-process'),
    },
  });
  const appClaude = app.claude().args;
  const appSettings = JSON.parse(appClaude[appClaude.indexOf('--settings') + 1]);
  assert.equal(appSettings.deniedMcpServers.some(({ serverName }) => (
    serverName === 'mousecrew_browser'
  )), false);
  const appConfig = JSON.parse(fs.readFileSync(
    appClaude[appClaude.indexOf('--mcp-config') + 1], 'utf8',
  ));
  assert.equal(appConfig.mcpServers.mousecrew_browser.type, 'http');
});

test('Claude settings keep the caller permissions while adding the tool allow list', (t) => {
  const { cfg, kimiCu } = fixture(t);
  const tokenFile = path.join(path.dirname(cfg.workDir), 'browser-auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'app-browser-token' }), { mode: 0o600 });
  const materializer = new McpConfig({
    ...cfg,
    browserMcp: { url: 'http://127.0.0.1:4567/mcp/browser', tokenFile },
  }, {
    kimiCu,
    processAccess: {
      token: 'scoped-app-browser-token',
      configDirectory: path.join(path.dirname(cfg.workDir), 'data', 'mcp', 'browser-process'),
    },
  });
  const additionalDirectories = ['/opt/mousecrew/kit/seat/manual'];
  const claude = materializer.claude({ permissions: { additionalDirectories } }).args;
  const settings = JSON.parse(claude[claude.indexOf('--settings') + 1]);
  assert.deepEqual(settings.permissions.additionalDirectories, additionalDirectories);
  assert.equal(settings.permissions.allow.includes('mcp__mousecrew_browser__snapshot'), true);

  const withoutTools = new McpConfig({ ...cfg, kimiCu: false, localMcp: false, browserMcp: null }, { kimiCu })
    .claude({ permissions: { additionalDirectories } }).args;
  const plain = JSON.parse(withoutTools[withoutTools.indexOf('--settings') + 1]);
  assert.deepEqual(plain.permissions, { additionalDirectories });
});
