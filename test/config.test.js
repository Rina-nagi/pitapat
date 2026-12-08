const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  load, validateAgents, validateProjects, normalizeAgent, defaultClaudeHome, resolveAgentsFile,
} = require('../src/config');

const ok = (agents) => validateAgents(agents).errors;

test('agent roster path precedence has one resolver shared by startup and config loading', () => {
  const previous = process.env.MOUSECREW_AGENTS;
  try {
    delete process.env.MOUSECREW_AGENTS;
    assert.equal(resolveAgentsFile({ root: '/config-root' }), path.join('/config-root', 'agents.json'));
    process.env.MOUSECREW_AGENTS = '/environment/agents.json';
    assert.equal(resolveAgentsFile({ root: '/config-root' }), '/environment/agents.json');
    assert.equal(
      resolveAgentsFile({ agentsFile: '/explicit/agents.json', root: '/config-root' }),
      '/explicit/agents.json',
    );
  } finally {
    if (previous === undefined) delete process.env.MOUSECREW_AGENTS;
    else process.env.MOUSECREW_AGENTS = previous;
  }
});

test('Claude account storage is resolved beside the active config for App and standalone layouts', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-claude-config-root-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appData = path.join(root, 'app-data');
  const appConfig = path.join(appData, 'config.json');
  const appAgents = path.join(appData, 'agents.json');
  fs.mkdirSync(appData, { recursive: true });
  fs.writeFileSync(appConfig, '{}\n');
  fs.writeFileSync(appAgents, '{"agents":[{"id":"config-probe","transport":"remote"}]}\n');
  const app = load({ configFile: appConfig, agentsFile: appAgents, root: path.join(root, 'repo') });
  assert.equal(app.config.claudeAccountsDir, path.join(appData, 'claude-accounts'));

  const standaloneData = path.join(root, 'standalone-data');
  const standaloneConfig = path.join(standaloneData, 'config.json');
  const standaloneAgents = path.join(standaloneData, 'agents.json');
  fs.mkdirSync(standaloneData, { recursive: true });
  fs.writeFileSync(standaloneConfig, '{}\n');
  fs.writeFileSync(standaloneAgents, '{"agents":[{"id":"config-probe","transport":"remote"}]}\n');
  const standalone = load({
    configFile: standaloneConfig, agentsFile: standaloneAgents, root: standaloneData,
  });
  assert.equal(standalone.config.claudeAccountsDir, path.join(standaloneData, 'claude-accounts'));
});

test('a minimal valid roster passes', () => {
  assert.deepEqual(ok([
    { id: 'backend', transport: 'local', workDir: '/tmp/x' },
  ]), []);
});

test('a side may omit parent, while branch uniqueness belongs to the workspace', () => {
  const workspaces = [
    { id: 'one', displayName: 'One', workDir: '/tmp/one' },
    { id: 'two', displayName: 'Two', workDir: '/tmp/two' },
  ];
  const side = { id: 'side-one', workspace: 'one', transport: 'local', workDir: '/tmp/one',
    side: { branch: '支线', parentThread: '主线', collected: false } };
  assert.deepEqual(validateAgents([side], workspaces).errors, []);
  const duplicate = validateAgents([
    side,
    { ...side, id: 'side-two', side: { ...side.side } },
  ], workspaces).errors;
  assert.ok(duplicate.some((error) => error.includes('only one side window')));
  assert.deepEqual(validateAgents([
    side,
    { ...side, id: 'other-workspace', workspace: 'two', workDir: '/tmp/two', side: { ...side.side } },
  ], workspaces).errors, []);
});

test('an empty workspace needs no placeholder agent', () => {
  const workspaces = [{ id: 'companion', displayName: 'Companion', workDir: '/tmp/companion' }];
  assert.deepEqual(validateAgents([], workspaces).errors, []);
});

test('Claude home is normalized once from the exported config owner', () => {
  const original = process.env.CLAUDE_CONFIG_DIR;
  try {
    process.env.CLAUDE_CONFIG_DIR = '/tmp/claude-env';
    const configured = normalizeAgent({ id: 'configured', claudeHome: '~/claude-agent' });
    assert.equal(configured.claudeHome, path.join(os.homedir(), 'claude-agent'));
    assert.equal(configured.claudeHomeExplicit, true);
    const environment = normalizeAgent({ id: 'environment' });
    assert.equal(environment.claudeHome, '/tmp/claude-env');
    assert.equal(environment.claudeHomeExplicit, false);
    delete process.env.CLAUDE_CONFIG_DIR;
    const fallback = normalizeAgent({ id: 'fallback' });
    assert.equal(fallback.claudeHome, path.join(os.homedir(), '.claude'));
    assert.equal(fallback.claudeHomeExplicit, false);
  } finally {
    if (original === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = original;
  }

  assert.equal(defaultClaudeHome({ env: {}, homeDir: '/fake-home' }), path.join('/fake-home', '.claude'));
  assert.equal(defaultClaudeHome({ env: { CLAUDE_CONFIG_DIR: '~/shared' }, homeDir: '/fake-home' }),
    path.join('/fake-home', 'shared'));
  const errors = ok([{ id: 'bad', transport: 'local', workDir: '/tmp/bad', claudeHome: '' }]);
  assert.ok(errors.some((error) => /claudeHome must be a non-empty string/.test(error)));
});

test('Claude command is optional, validated, and preserved for the runner', () => {
  const configured = {
    id: 'configured', transport: 'local', runner: 'claude',
    workDir: '/tmp/configured', cliCommand: '/opt/claude/bin/claude',
  };
  assert.deepEqual(ok([configured]), []);
  assert.equal(normalizeAgent(configured).cliCommand, '/opt/claude/bin/claude');
  assert.equal(normalizeAgent({
    id: 'default', transport: 'local', runner: 'claude', workDir: '/tmp/default',
  }).cliCommand, null);
  assert.ok(ok([{
    id: 'bad', transport: 'local', runner: 'claude', workDir: '/tmp/bad', cliCommand: '',
  }]).some((error) => /cliCommand must be a non-empty string/.test(error)));
});

test('tool permissions default to ask and reject values outside ask or never', () => {
  const raw = {
    id: 'legacy', transport: 'local', runner: 'claude', workDir: '/tmp/legacy',
  };
  const legacy = normalizeAgent(raw);
  assert.equal(legacy.permissions, 'ask');
  assert.equal(normalizeAgent({ ...raw, permissions: 'never' }).permissions, 'never');
  assert.deepEqual(ok([{ ...raw, permissions: 'ask' }]), []);
  assert.deepEqual(ok([{ ...raw, permissions: 'never' }]), []);
  assert.ok(ok([{ ...raw, permissions: 'sometimes' }])
    .some((error) => /permissions must be "ask" or "never"/.test(error)));
});

test('local MCP and KimiCU switches default on and require booleans', () => {
  const raw = {
    id: 'legacy-mcp', transport: 'local', runner: 'claude',
    workDir: path.join(os.tmpdir(), 'legacy-mcp'),
  };
  assert.equal(normalizeAgent(raw).localMcp, true);
  assert.equal(normalizeAgent(raw).kimiCu, true);
  assert.equal(normalizeAgent({ ...raw, localMcp: false, kimiCu: false }).localMcp, false);
  assert.equal(normalizeAgent({ ...raw, localMcp: false, kimiCu: false }).kimiCu, false);
  assert.deepEqual(ok([{ ...raw, localMcp: true, kimiCu: false }]), []);
  assert.ok(ok([{ ...raw, localMcp: 'yes' }]).some(error => /localMcp must be a boolean/.test(error)));
  assert.ok(ok([{ ...raw, kimiCu: null }]).some(error => /kimiCu must be a boolean/.test(error)));
});

test('window lifestyle settings use workspace defaults and reject invalid roster values', () => {
  const companion = normalizeAgent({
    id: 'companion-window', workspace: 'companion', transport: 'local',
    runner: 'claude', workDir: '/tmp/companion-window',
  });
  const work = normalizeAgent({
    id: 'work-window', workspace: 'backend', transport: 'local',
    runner: 'claude', workDir: '/tmp/work-window',
  });
  assert.deepEqual(
    [companion.compactKind, companion.lifetick, companion.wakeMessage],
    ['work', false, null],
  );
  const companionSeat = normalizeAgent({
    id: 'companion-seat-window', workspace: 'companion', transport: 'local',
    runner: 'claude', workDir: '/tmp/companion-seat-window',
  }, [{ id: 'companion', companion: true }]);
  assert.equal(companionSeat.compactKind, 'work-companion');
  assert.deepEqual(
    [work.compactKind, work.lifetick, work.wakeMessage],
    ['work', false, null],
  );
  const configured = normalizeAgent({
    id: 'configured-window', transport: 'local', runner: 'claude',
    workDir: '/tmp/configured-window', compactKind: 'companion', lifetick: true,
    wakeMessage: 'wake gently',
  });
  assert.deepEqual(
    [configured.compactKind, configured.lifetick, configured.wakeMessage],
    ['companion', true, 'wake gently'],
  );
  assert.deepEqual([companion.autoCompact, work.autoCompact, configured.autoCompact], [false, false, false]);
  assert.deepEqual([companion.idleShutdown, work.idleShutdown, configured.idleShutdown], [true, true, true]);
  assert.equal(companion.idleTimeoutMs, 60 * 60 * 1000);
  assert.equal(normalizeAgent({
    id: 'no-idle-shutdown', transport: 'local', runner: 'claude',
    workDir: '/tmp/no-idle-shutdown', idleShutdown: false, idleTimeoutMs: 12_345,
  }).idleShutdown, false);
  assert.equal(normalizeAgent({
    id: 'custom-idle-timeout', transport: 'local', runner: 'claude',
    workDir: '/tmp/custom-idle-timeout', idleTimeoutMs: 12_345,
  }).idleTimeoutMs, 12_345);
  for (const idleTimeoutMs of [0, -1]) {
    assert.equal(normalizeAgent({
      id: `invalid-idle-timeout-${idleTimeoutMs}`, transport: 'local', runner: 'claude',
      workDir: '/tmp/invalid-idle-timeout', idleTimeoutMs,
    }).idleTimeoutMs, 60 * 60 * 1000);
  }
  const kimi = {
    id: 'kimi-window', transport: 'local', runner: 'pi', workDir: '/tmp/kimi-window',
    pi: { provider: 'kimi-coding', model: 'k3', extensions: [], args: [] },
  };
  assert.equal(normalizeAgent({ ...kimi, autoCompact: true }).autoCompact, true);
  assert.equal(normalizeAgent({ ...kimi, autoCompact: false }).autoCompact, false);
  // A stored switch outlives a move to a model it does not apply to; it must not block loading.
  assert.deepEqual(ok([
    { ...kimi, autoCompact: true },
    { ...kimi, id: 'kimi-256k', workDir: '/tmp/kimi-256k', autoCompact: true, pi: { ...kimi.pi, model: 'k3-256k' } },
    { id: 'claude-window', transport: 'local', runner: 'claude', workDir: '/tmp/claude-window', autoCompact: true },
  ]), []);
  for (const invalid of [
    { compactKind: 'other' },
    { autoCompact: 'yes' },
    { autoCompact: 1 },
    { autoCompact: null },
    { idleShutdown: 'yes' },
    { idleShutdown: 1 },
    { idleShutdown: null },
    { autoWash: { enabled: true, by: 'tokens', limit: 0 } },
    { autoWash: { enabled: true, by: 'other', limit: 1 } },
    { autoWash: null },
    { lifetick: 'yes' },
    { wakeMessage: 42 },
    { wakeMessage: 'x'.repeat(2001) },
  ]) {
    assert.ok(ok([{
      id: 'invalid-window', transport: 'local', runner: 'claude',
      workDir: '/tmp/invalid-window', ...invalid,
    }]).length > 0);
  }
});

test('Pi and Claude wake items share validation while unsupported runners are rejected', () => {
  const wakeItems = [
    { name: 'identity', mode: 'file', path: '/tmp/identity.md', maxBytes: 1000 },
    { name: 'handoff', mode: 'latest', path: '/tmp/handoff', maxBytes: 2000 },
    {
      name: 'memory', mode: 'command', command: ['/tmp/wake-memory', '--plain'],
      timeoutMs: 3000, maxBytes: 60000,
    },
  ];
  const pi = {
    id: 'pi-wake', transport: 'local', runner: 'pi', workDir: '/tmp/pi-wake', wakeItems,
    pi: { provider: 'provider-a', model: 'model-a', extensions: [], args: [] },
  };
  assert.deepEqual(ok([pi]), []);
  assert.deepEqual(normalizeAgent(pi).wakeItems, wakeItems);
  assert.deepEqual(normalizeAgent({ ...pi, wakeItems: undefined }).wakeItems, []);
  const claude = {
    id: 'claude-wake', transport: 'local', runner: 'claude', workDir: '/tmp/claude-wake', wakeItems,
  };
  assert.deepEqual(ok([claude]), []);
  assert.deepEqual(normalizeAgent(claude).wakeItems, wakeItems);
  assert.deepEqual(normalizeAgent({ ...claude, wakeItems: undefined }).wakeItems, []);

  const invalid = [
    { value: 'not-an-array', message: /wakeItems must be an array/ },
    { value: [{ mode: 'file', path: '/tmp/a', maxBytes: 1 }], message: /wakeItems\[0\]\.name/ },
    { value: [{ name: 'x', mode: 'command', command: 'echo x', timeoutMs: 10, maxBytes: 1 }], message: /wakeItems\[0\]\.command/ },
    { value: [{ name: 'x', mode: 'command', command: ['echo'], timeoutMs: 0, maxBytes: 1 }], message: /wakeItems\[0\]\.timeoutMs/ },
    { value: [{ name: 'x', mode: 'file', path: '/tmp/a', maxBytes: 1, extra: true }], message: /wakeItems\[0\]\.extra/ },
  ];
  for (const entry of invalid) {
    assert.ok(ok([{ ...pi, wakeItems: entry.value }]).some(error => entry.message.test(error)));
  }
  assert.ok(ok([{
    id: 'exec-wake', transport: 'local', runner: 'exec', workDir: '/tmp/exec-wake', wakeItems,
    exec: { command: 'cat' },
  }]).some(error => /wakeItems are only supported by Claude and Pi windows/.test(error)));
});

test('standalone gets reply, crew, and todo MCPs while the App gets all five', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-app-context-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, 'config.json');
  const agentsFile = path.join(dir, 'agents.json');
  const tokenFile = path.join(dir, 'auth.json');
  fs.writeFileSync(configFile, JSON.stringify({
    host: '127.0.0.1', port: 4567, tokenFile,
  }));
  fs.writeFileSync(agentsFile, JSON.stringify({
    agents: [{ id: 'mouse', transport: 'local', workDir: dir }],
  }));

  const standalone = load({ configFile, agentsFile, root: dir });
  assert.equal(standalone.config.browserMcp, null);
  assert.equal(standalone.config.imageMcp, null);
  assert.equal(standalone.agents[0].browserMcp, null);
  assert.equal(standalone.agents[0].imageMcp, null);
  const browserMcp = {
    url: 'http://127.0.0.1:4567/mcp/browser', tokenFile,
  };
  const imageMcp = {
    url: 'http://127.0.0.1:4567/mcp/image', tokenFile,
  };
  const replyAttachmentMcp = {
    url: 'http://127.0.0.1:4567/mcp/reply-attachment', tokenFile,
  };
  const crewMcp = {
    url: 'http://127.0.0.1:4567/mcp/crew', tokenFile,
  };
  const todoMcp = {
    url: 'http://127.0.0.1:4567/mcp/todo', tokenFile,
  };
  assert.deepEqual(standalone.config.replyAttachmentMcp, replyAttachmentMcp);
  assert.deepEqual(standalone.config.crewMcp, crewMcp);
  assert.deepEqual(standalone.config.todoMcp, todoMcp);
  assert.deepEqual(standalone.agents[0].replyAttachmentMcp, replyAttachmentMcp);
  assert.deepEqual(standalone.agents[0].crewMcp, crewMcp);
  assert.deepEqual(standalone.agents[0].todoMcp, todoMcp);

  const app = load({ configFile, agentsFile, root: dir, appContext: true });
  assert.deepEqual(app.config.browserMcp, browserMcp);
  assert.deepEqual(app.config.imageMcp, imageMcp);
  assert.deepEqual(app.config.replyAttachmentMcp, replyAttachmentMcp);
  assert.deepEqual(app.config.crewMcp, crewMcp);
  assert.deepEqual(app.config.todoMcp, todoMcp);
  assert.deepEqual(app.agents[0].browserMcp, browserMcp);
  assert.deepEqual(app.agents[0].imageMcp, imageMcp);
  assert.deepEqual(app.agents[0].replyAttachmentMcp, replyAttachmentMcp);
  assert.deepEqual(app.agents[0].crewMcp, crewMcp);
  assert.deepEqual(app.agents[0].todoMcp, todoMcp);
});

test('project paths default beside their owners and resolve configured overrides', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-projects-dir-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({
    agents: [{ id: 'mouse', transport: 'local', workDir: dir }],
  }));
  const defaultsFile = path.join(dir, 'defaults.json');
  const workspaceRoot = path.join(dir, 'workspace-home');
  fs.writeFileSync(defaultsFile, '{}');
  const defaults = load({ configFile: defaultsFile, agentsFile, root: dir, workspaceRoot }).config;
  assert.equal(defaults.projectsDir, path.join(os.homedir(), 'mousecrew', 'projects'));
  assert.equal(defaults.projectDiscoveryFile, path.join(dir, 'data', 'project-discovery.json'));
  assert.equal(defaults.workspaceRoot, workspaceRoot);

  const configuredFile = path.join(dir, 'configured.json');
  fs.writeFileSync(configuredFile, JSON.stringify({
    projectsDir: './project-documents', projectDiscoveryFile: './discovery-consent.json',
  }));
  const configured = load({ configFile: configuredFile, agentsFile, root: dir }).config;
  assert.equal(configured.projectsDir, path.join(dir, 'project-documents'));
  assert.equal(configured.projectDiscoveryFile, path.join(dir, 'discovery-consent.json'));
  assert.equal(configured.workspaceRoot, null);

  for (const invalid of [{ projectsDir: '' }, { projectDiscoveryFile: '' }]) {
    fs.writeFileSync(configuredFile, JSON.stringify(invalid));
    assert.throws(() => load({ configFile: configuredFile, agentsFile, root: dir }), /projectsDir|projectDiscoveryFile/);
  }
});

test('phone storage sits beside the token and mobile output defaults beside the backend', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-phone-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const agentsFile = path.join(dir, 'agents.json');
  const tokenFile = path.join(dir, 'auth.json');
  fs.writeFileSync(agentsFile, JSON.stringify({ agents: [{ id: 'mouse', transport: 'remote' }] }));
  const defaultConfig = path.join(dir, 'default.json');
  fs.writeFileSync(defaultConfig, JSON.stringify({ tokenFile }));
  const defaults = load({ configFile: defaultConfig, agentsFile, root: dir }).config;
  assert.equal(defaults.phonesFile, path.join(dir, 'phones.json'));
  assert.equal(defaults.mobileDir, path.resolve(__dirname, '..', 'desktop/renderer/dist-mobile'));

  const configuredFile = path.join(dir, 'configured.json');
  fs.writeFileSync(configuredFile, JSON.stringify({ tokenFile, phonesFile: './state/phones.json', mobileDir: './mobile' }));
  const configured = load({ configFile: configuredFile, agentsFile, root: dir }).config;
  assert.equal(configured.phonesFile, path.join(dir, 'state/phones.json'));
  assert.equal(configured.mobileDir, path.join(dir, 'mobile'));
});

test('telegram secret storage is opt-in and resolves from the config root', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-config-telegram-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({ agents: [{
    id: 'one', transport: 'local', runner: 'claude', workDir: path.join(dir, 'work'),
  }] }));
  const defaultsFile = path.join(dir, 'defaults.json');
  fs.writeFileSync(defaultsFile, '{}');
  assert.equal(load({ root: dir, configFile: defaultsFile, agentsFile }).config.telegramFile, null);
  const configFile = path.join(dir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({ telegramFile: './secrets/telegram.json' }));
  assert.equal(load({ root: dir, configFile, agentsFile }).config.telegramFile,
    path.join(dir, 'secrets', 'telegram.json'));
  fs.writeFileSync(configFile, JSON.stringify({ telegramFile: '' }));
  assert.throws(() => load({ root: dir, configFile, agentsFile }), /telegramFile must be a non-empty path/);
});

test('a mention contained in another mention is allowed — the longest name wins', () => {
  // Containment used to be refused because "@arch" also fired inside "@architect".
  // Mention resolution now picks the longest matching name, so nested names coexist
  // (secondary windows carry "主名 · 事" style ids). Two agents claiming the *same*
  // name is still refused below; that check is untouched.
  const errors = ok([
    { id: 'arch', transport: 'local', workDir: '/tmp/a' },
    { id: 'architect', transport: 'local', workDir: '/tmp/b' },
  ]);
  assert.deepEqual(errors, []);
});

test('a prefix within one agent\'s own aliases is fine', () => {
  assert.deepEqual(ok([
    { id: 'frontend', displayName: 'frontend', aliases: ['front', 'fe'], transport: 'local', workDir: '/tmp/f' },
  ]), []);
});

test('two agents cannot claim the same mention', () => {
  const errors = ok([
    { id: 'a', displayName: 'dev', transport: 'local', workDir: '/tmp/a' },
    { id: 'b', aliases: ['dev'], transport: 'local', workDir: '/tmp/b' },
  ]);
  assert.ok(errors.some((e) => /claimed by both/.test(e)));
});

test('retired roster keys behave just like any unrecognized key', () => {
  const raw = { id: 'a', transport: 'local', workDir: '/tmp/a' };
  const retired = { ...raw, canMerge: true, selfManaged: true };
  assert.deepEqual(ok([raw, { ...retired, id: 'b', workDir: '/tmp/b' }]), []);
  assert.deepEqual(normalizeAgent(retired), normalizeAgent({ ...raw, unrecognizedKey: true }));
});

test('structural mistakes are caught with a usable message', () => {
  const errors = ok([
    { id: 'x', transport: 'teleport', workDir: '/tmp/x' },
    { id: 'y', transport: 'local', runner: 'exec', workDir: '/tmp/y' },
    { id: 'z', transport: 'terminal' },
    { id: 'w', transport: 'local' },
    { id: 'v', transport: 'local', workDir: '/tmp/v', repos: 'myrepo' },
  ]);
  assert.ok(errors.some((e) => /transport "teleport"/.test(e)));
  assert.ok(errors.some((e) => /exec.command/.test(e)));
  assert.ok(errors.some((e) => /terminal\.adapter/.test(e)));
  assert.ok(errors.some((e) => /local agents need a workDir/.test(e)));
  assert.ok(errors.some((e) => /repos must be an array/.test(e)));
});

test('a Pi runner is accepted and receives the default command during normalization', () => {
  const agent = {
    id: 'pi-worker',
    transport: 'local',
    runner: 'pi',
    workDir: '/tmp/pi-worker',
    pi: {
      provider: 'provider-a',
      model: 'model-a',
      sessionDir: path.resolve('/tmp/pi-sessions'),
      extensions: ['/tmp/extension.js'],
      args: ['--no-skills'],
    },
  };
  assert.deepEqual(ok([agent]), []);
  assert.deepEqual(normalizeAgent(agent).pi, { ...agent.pi, command: ['pi'] });
});

test('workspace memory switches are on unless the row says false, and a broken value never fails startup', () => {
  const agent = { id: 'one', displayName: 'worker', workspace: 'dev', transport: 'local' };
  const withMemory = memory => normalizeAgent(agent,
    [{ id: 'dev', displayName: 'Development', workDir: '/tmp/dev', ...(memory === undefined ? {} : { memory }) }]);
  assert.deepEqual(withMemory(undefined).memory, { library: true, recall: true });
  assert.deepEqual(withMemory({}).memory, { library: true, recall: true });
  assert.deepEqual(withMemory({ library: false }).memory, { library: false, recall: true });
  assert.deepEqual(withMemory({ recall: false }).memory, { library: true, recall: false });
  assert.deepEqual(withMemory({ library: false, recall: false }).memory, { library: false, recall: false });
  for (const broken of [{ library: 'off' }, { recall: 0 }, [], 'off']) {
    assert.deepEqual(withMemory(broken).memory, { library: true, recall: true });
    assert.deepEqual(validateAgents([agent],
      [{ id: 'dev', displayName: 'Development', workDir: '/tmp/dev', memory: broken }]).errors, [],
    '一栅写坏了不该让后台起不来');
  }
  assert.deepEqual(normalizeAgent(agent).memory, { library: true, recall: true });
  const locked = [{ id: 'dev', displayName: 'Development', workDir: '/tmp/dev',
    memory: { library: false }, mouse: { displayName: 'lock', runner: 'pi' } }];
  assert.deepEqual(normalizeAgent(agent, locked).memory, { library: false, recall: true });
});

test('点过接入的工作区把外部记忆库那几格带进窗口配置，坏值当没点过', () => {
  const agent = { id: 'one', displayName: 'worker', workspace: 'dev', transport: 'local' };
  const withExternal = (external) => normalizeAgent(agent,
    [{ id: 'dev', displayName: 'Development', workDir: '/tmp/dev', memory: { external } }]).memory;
  const since = '2026-11-18T23:00:00.000Z';
  // 工作区根按这台平台的写法展开（Windows 上 /tmp 会带盘符）。
  assert.deepEqual(withExternal({ since }), {
    library: true, recall: true, external: { since, connectedAt: null, workDir: path.resolve('/tmp/dev') },
  });
  assert.deepEqual(withExternal({ since, connectedAt: '2026-11-18T23:05:00.000Z' }).external.connectedAt,
    '2026-11-18T23:05:00.000Z');
  for (const broken of [{}, { since: 'x' }, { since: 42 }, [], 'since', null]) {
    assert.deepEqual(withExternal(broken), { library: true, recall: true }, JSON.stringify(broken));
  }
});

test('窗口自己的 workDir 指别处：外部记忆库那一格照样按工作区根', () => {
  const since = '2026-11-18T23:00:00.000Z';
  const cfg = normalizeAgent(
    { id: 'one', displayName: 'worker', workspace: 'dev', transport: 'local', workDir: '/tmp/dev/window' },
    [{ id: 'dev', displayName: 'Development', workDir: '/tmp/dev', memory: { external: { since } } }],
  );
  assert.equal(cfg.workDir, '/tmp/dev/window', '窗口自己的 cwd 不动');
  assert.deepEqual(cfg.memory.external,
    { since, connectedAt: null, workDir: path.resolve('/tmp/dev') });
});

test('workspace windows inherit one directory and Pi defaults are split by window id', () => {
  const workspaces = [{ id: 'dev', displayName: 'Development', workDir: '/tmp/shared-dev' }];
  const agents = [
    { id: 'one', displayName: 'worker', workspace: 'dev', transport: 'local' },
    {
      id: 'two', displayName: 'worker', workspace: 'dev', transport: 'local', runner: 'pi',
      pi: { provider: 'provider-a', model: 'model-a', extensions: [], args: [] },
    },
  ];
  assert.deepEqual(validateAgents(agents, workspaces).errors, []);
  const normalized = normalizeAgent(agents[1], workspaces);
  assert.equal(normalized.workDir, '/tmp/shared-dev');
  assert.equal(normalized.pi.sessionDir, path.join('/tmp/shared-dev', '.mousecrew/sessions/two'));
});

test('workspace home identities validate once and derive live mouse identity without replacing window addresses', () => {
  const workspaces = [
    { id: 'one', displayName: 'One', workDir: '/tmp/identity-one',
      homeIdentity: { id: 'mouse-one', aliases: ['甲'] } },
    { id: 'two', displayName: 'Two', workDir: '/tmp/identity-two',
      homeIdentity: { id: 'mouse-two', aliases: ['乙'] } },
  ];
  const raw = { id: 'window', workspace: 'one', transport: 'local', workDir: '/tmp/identity-window',
    homeIdentity: { id: 'old-window-address', aliases: ['旧窗'] } };
  assert.deepEqual(validateAgents([raw], workspaces).errors, []);
  const normalized = normalizeAgent(raw, workspaces);
  assert.deepEqual(normalized.homeIdentity, raw.homeIdentity);
  assert.deepEqual(normalized.workspaceIdentity, workspaces[0].homeIdentity);
  assert.equal(normalized.mouseName, '甲');
  const named = [{ ...workspaces[0], mouseName: '新鼠',
    homeIdentity: { ...workspaces[0].homeIdentity, name: '新鼠' } }, workspaces[1]];
  assert.deepEqual(validateAgents([raw], named).errors, []);
  assert.equal(normalizeAgent(raw, named).mouseName, '新鼠');
  assert.ok(validateAgents([raw], [{ ...named[0], mouseName: '另一只' }, named[1]]).errors
    .some(error => error.includes('must match homeIdentity.name')));
  assert.ok(validateAgents([raw], [{ ...workspaces[0], mouseName: '坏@名' }, workspaces[1]]).errors
    .some(error => error.includes('mouseName')));
  assert.ok(validateAgents([raw], [workspaces[0], { ...workspaces[1],
    homeIdentity: { id: 'mouse-one', aliases: ['丙'] } }]).errors.some(error => error.includes('already claimed')));
  assert.ok(validateAgents([raw], workspaces.map(workspace => ({ ...workspace, mouseName: '同名鼠' }))).errors
    .some(error => error.includes('already claimed')));
  assert.ok(validateAgents([raw], [{ ...workspaces[0], mouse: { runner: 'pi' } }]).errors
    .some(error => error.includes('locked workspace')));
});

test('a locked workspace owns one mouse config and derives each window session path', (t) => {
  const workspaces = [{
    id: 'frontend', displayName: 'Frontend', workDir: '/tmp/frontend',
    mouse: {
      displayName: '潮', runner: 'pi', permissions: 'never', wakeItems: [],
      autoWash: { enabled: true, by: 'compactions', limit: 37 },
      pi: { provider: 'openai-codex', model: 'gpt-6-astra', extensions: [], args: [] },
    },
  }];
  const window = { id: 'frontend-window', workspace: 'frontend', aliases: ['潮'] };
  assert.deepEqual(validateAgents([window], workspaces).errors, []);
  const normalized = normalizeAgent(window, workspaces);
  assert.equal(normalized.displayName, '潮');
  assert.equal(normalized.runner, 'pi');
  assert.equal(normalized.permissions, 'never');
  assert.equal(normalized.pi.sessionDir, path.join('/tmp/frontend', '.mousecrew/sessions/frontend-window'));

  const duplicated = validateAgents([{ ...window, runner: 'claude' }], workspaces).errors;
  assert.ok(duplicated.some(error => error.includes('agent "frontend-window"') && error.includes('runner')));
  assert.ok(validateAgents([window, { id: 'other', workspace: 'frontend' }], workspaces).errors
    .some(error => error.includes('at most one window')));
  assert.ok(validateAgents([window], [{ ...workspaces[0], mouseName: '第二份' }]).errors
    .some(error => error.includes('mouse.displayName')));
  const fixedSession = [{ ...workspaces[0], mouse: {
    ...workspaces[0].mouse, pi: { ...workspaces[0].mouse.pi, sessionDir: '/tmp/shared' },
  } }];
  assert.ok(validateAgents([], fixedSession).errors.some(error => error.includes('created from each new window id')));

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-locked-reload-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configFile = path.join(root, 'config.json');
  const agentsFile = path.join(root, 'agents.json');
  fs.writeFileSync(configFile, '{}');
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: [window] }));
  const reloaded = load({ configFile, agentsFile, root });
  assert.deepEqual(reloaded.roster[0], window);
  assert.equal(reloaded.agents[0].displayName, '潮');
  assert.deepEqual(reloaded.agents[0].autoWash, workspaces[0].mouse.autoWash);
  assert.equal(reloaded.agents[0].pi.sessionDir, path.join('/tmp/frontend', '.mousecrew/sessions/frontend-window'));
});

test('Pi session directories resolve from the window working directory', () => {
  const normalized = normalizeAgent({
    id: 'relative', transport: 'local', runner: 'pi', workDir: '/tmp/pi-window',
    pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: '.mousecrew/sessions/relative',
      extensions: [], args: [],
    },
  });
  assert.equal(normalized.pi.sessionDir, path.resolve('/tmp/pi-window/.mousecrew/sessions/relative'));
});

test('cross-workspace directory and mention sharing remain invalid', () => {
  const workspaces = [
    { id: 'left', displayName: 'Left', workDir: '/tmp/shared' },
    { id: 'right', displayName: 'Right', workDir: '/tmp/shared' },
  ];
  assert.ok(validateAgents([], workspaces).errors.some((error) => /same path/.test(error)));
  const errors = validateAgents([
    { id: 'one', displayName: 'worker', workspace: 'left', transport: 'local' },
    { id: 'two', displayName: 'worker', workspace: 'right', transport: 'local' },
  ], workspaces).errors;
  assert.ok(errors.some((error) => /same path/.test(error)));
  assert.ok(errors.some((error) => /claimed by both/.test(error)));
});

test('an explicit window workDir overrides its workspace directory', () => {
  const errors = validateAgents([{
    id: 'one', workspace: 'dev', transport: 'local', workDir: '/tmp/other',
  }], [{ id: 'dev', displayName: 'Dev', workDir: '/tmp/dev' }]).errors;
  assert.deepEqual(errors, []);
  const window = normalizeAgent({ id: 'one', workspace: 'dev', workDir: '/tmp/other' },
    [{ id: 'dev', displayName: 'Dev', workDir: '/tmp/dev' }]);
  assert.equal(window.workDir, '/tmp/other');
  assert.equal(window.workspaceDir, path.resolve('/tmp/dev'), '工作区的设置要回工作区目录读');
});

test('a Pi runner names every missing or malformed protocol field', () => {
  const valid = {
    provider: 'provider-a',
    model: 'model-a',
    sessionDir: '/tmp/pi-sessions',
    extensions: [],
    args: [],
  };
  const errorsFor = (pi) => ok([{
    id: 'pi-worker', transport: 'local', runner: 'pi', workDir: '/tmp/pi-worker', pi,
  }]);

  assert.ok(errorsFor(null).some((error) => /needs pi config/.test(error)));
  for (const key of ['provider', 'model']) {
    for (const value of [undefined, '']) {
      assert.ok(errorsFor({ ...valid, [key]: value }).some((error) => new RegExp(`pi\\.${key}`).test(error)));
    }
  }
  assert.ok(errorsFor({ ...valid, sessionDir: '' }).some((error) => /pi\.sessionDir/.test(error)));
  for (const key of ['extensions', 'args']) {
    for (const value of [undefined, ['valid', 1]]) {
      assert.ok(errorsFor({ ...valid, [key]: value }).some((error) => new RegExp(`pi\\.${key}`).test(error)));
    }
  }
  for (const command of [[], ['pi', ''], ['pi', 1]]) {
    assert.ok(errorsFor({ ...valid, command }).some((error) => /pi\.command/.test(error)));
  }
  for (const env of [null, [], { VALID: 1 }]) {
    assert.ok(errorsFor({ ...valid, env }).some((error) => /pi\.env/.test(error)));
  }
});

test('duplicate ids are caught', () => {
  const errors = ok([
    { id: 'dup', transport: 'local', workDir: '/tmp/a' },
    { id: 'dup', transport: 'local', workDir: '/tmp/b' },
  ]);
  assert.ok(errors.some((e) => /duplicate id/.test(e)));
});

test('two local agents cannot resolve to the same workDir', () => {
  const errors = ok([
    { id: 'a', transport: 'local', workDir: '/tmp/mousecrew-shared' },
    { id: 'b', transport: 'local', workDir: '/tmp/../tmp/mousecrew-shared' },
  ]);
  assert.ok(errors.some((error) => /agent "b".*agent "a".*mousecrew-shared/.test(error)));
});

test('terminal input-box detection only accepts a known reader', () => {
  assert.deepEqual(ok([
    { id: 'term', transport: 'terminal', terminal: { adapter: 'tmux', inputBox: 'claude-code' } },
  ]), []);
  assert.ok(ok([
    { id: 'term', transport: 'terminal', terminal: { adapter: 'tmux', inputBox: 'unknown-cli' } },
  ]).some((error) => /terminal\.inputBox must be "claude-code"/.test(error)));
});

test('empty terminal busy patterns are rejected', () => {
  assert.ok(ok([
    { id: 'term', transport: 'terminal', terminal: { adapter: 'tmux', busyPattern: '' } },
  ]).some((error) => /terminal\.busyPattern must be a non-empty string/.test(error)));
});

test('the old verifyRepos array is refused with the object format in the error', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, 'config.json');
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(configFile, JSON.stringify({ verifyRepos: ['/tmp/repo'] }));
  fs.writeFileSync(agentsFile, JSON.stringify({
    agents: [{ id: 'worker', transport: 'local', workDir: '/tmp/worker' }],
  }));

  assert.throws(
    () => load({ configFile, agentsFile, root: dir }),
    /verifyRepos: expected an object keyed by repo.*\{ "repo": \["\/path\/to\/clone"\] \}/,
  );
});

test('delivery batching config has defaults and refuses invalid types at startup', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-delivery-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({
    agents: [{ id: 'worker', transport: 'local', workDir: '/tmp/worker' }],
  }));
  const defaultsFile = path.join(dir, 'config-defaults.json');
  fs.writeFileSync(defaultsFile, '{}');
  assert.deepEqual(load({ configFile: defaultsFile, agentsFile, root: dir }).config.delivery, {
    stalePendingMs: 600000,
    maxPending: 200,
    batchGroup: true,
    inlineLimit: 600,
    forceOnExpiry: true,
    forcedGraceMs: 120000,
    draftQuietMs: 120000,
    forcedDraftHoldMs: 90000,
    wakeDir: null,
    wakeMaxContent: 600,
    wakeSettleMs: 5000,
    rotationPollMs: 300000,
  });
  for (const [delivery, expected] of [
    [{ batchGroup: 'yes' }, /delivery\.batchGroup must be a boolean/],
    [{ inlineLimit: 0 }, /delivery\.inlineLimit must be a positive integer/],
    [{ forceOnExpiry: 'yes' }, /delivery\.forceOnExpiry must be a boolean/],
    [{ forcedGraceMs: 0 }, /delivery\.forcedGraceMs must be a positive integer/],
    [{ draftQuietMs: 0 }, /delivery\.draftQuietMs must be a positive integer/],
    [{ forcedDraftHoldMs: -1 }, /delivery\.forcedDraftHoldMs must be a non-negative integer/],
    [{ wakeDir: '' }, /delivery\.wakeDir must be a non-empty path/],
    [{ wakeMaxContent: 0 }, /delivery\.wakeMaxContent must be a positive integer/],
    [{ wakeSettleMs: -1 }, /delivery\.wakeSettleMs must be a non-negative integer/],
    [{ rotationPollMs: 0 }, /delivery\.rotationPollMs must be a positive integer/],
  ]) {
    const configFile = path.join(dir, `config-${Object.keys(delivery)[0]}.json`);
    fs.writeFileSync(configFile, JSON.stringify({ delivery }));
    assert.throws(() => load({ configFile, agentsFile, root: dir }), expected);
  }
});

test('terminal rotation accepts one or more known rules and rejects incomplete rules', () => {
  const terminal = (rotation) => [{
    id: 'term', transport: 'terminal', terminal: { adapter: 'fake', rotation },
  }];
  assert.deepEqual(ok(terminal({ kind: 'tokens', limit: 120000 })), []);
  assert.deepEqual(ok(terminal([
    { kind: 'tokens', limit: 120000 },
    { kind: 'marker', marker: '"type":"compacted"', limit: 10 },
  ])), []);

  for (const [rotation, expected] of [
    [[], /must contain at least one rule/],
    [{ kind: 'bytes', limit: 10 }, /kind must be "tokens" or "marker"/],
    [{ kind: 'tokens', limit: 0 }, /limit must be a positive integer/],
    [{ kind: 'marker', limit: 2 }, /marker must be a non-empty string/],
  ]) {
    assert.ok(ok(terminal(rotation)).some((error) => expected.test(error)));
  }
});

test('a configured wake directory is resolved from the config root', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wake-path-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, 'config.json');
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(configFile, JSON.stringify({ delivery: { wakeDir: './state/wake' } }));
  fs.writeFileSync(agentsFile, JSON.stringify({
    agents: [{ id: 'worker', transport: 'terminal', terminal: { adapter: 'fake' } }],
  }));

  assert.equal(load({ configFile, agentsFile, root: dir }).config.delivery.wakeDir,
    path.join(dir, 'state', 'wake'));
});

test('context-watch keeps the token threshold and tolerates removed handoff keys', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-context-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({
    agents: [{ id: 'worker', transport: 'local', workDir: '/tmp/worker' }],
  }));
  const write = (name, contextWatch) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, JSON.stringify({ contextWatch }));
    return file;
  };

  const defaults = load({ configFile: write('defaults.json', {}), agentsFile, root: dir }).config.contextWatch;
  assert.equal(defaults.thresholdTokens, null);
  assert.equal(Object.hasOwn(defaults, 'noHandoff'), false);
  assert.equal(Object.hasOwn(defaults, 'handoffMaxAgeDays'), false);
  const legacy = load({
    configFile: write('set.json', {
      thresholdTokens: 120000, noHandoff: ['worker'], handoffMaxAgeDays: -1,
    }),
    agentsFile,
    root: dir,
  }).config.contextWatch;
  assert.equal(legacy.thresholdTokens, 120000);
  assert.throws(() => load({ configFile: write('bad-token.json', { thresholdTokens: 0 }), agentsFile, root: dir }), /thresholdTokens/);
});

test('draft hold timing only constrains rosters that enable input-box detection', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-draft-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, 'config.json');
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(configFile, JSON.stringify({ delivery: { forcedGraceMs: 60000 } }));
  fs.writeFileSync(agentsFile, JSON.stringify({
    agents: [{ id: 'worker', transport: 'terminal', terminal: { adapter: 'fake' } }],
  }));

  assert.equal(load({ configFile, agentsFile, root: dir }).config.delivery.forcedGraceMs, 60000,
    'an existing short grace remains valid while the new gate is disabled');

  fs.writeFileSync(agentsFile, JSON.stringify({
    agents: [{
      id: 'worker', transport: 'terminal',
      terminal: { adapter: 'fake', inputBox: 'claude-code' },
    }],
  }));
  assert.throws(
    () => load({ configFile, agentsFile, root: dir }),
    /delivery\.forcedDraftHoldMs must be shorter than delivery\.forcedGraceMs when terminal\.inputBox is enabled/,
  );

  fs.writeFileSync(configFile, JSON.stringify({ delivery: { forcedGraceMs: 120000 } }));
  assert.equal(load({ configFile, agentsFile, root: dir }).config.delivery.forcedDraftHoldMs, 90000);
});

test('an empty roster is an error, not an empty crew', () => {
  assert.ok(validateAgents([]).errors.length);
});

test('projects require unique ids and unique 2-5 letter uppercase prefixes', () => {
  assert.deepEqual(validateProjects([
    { id: 'app', name: 'Application', prefix: 'APP' },
    { id: 'docs', name: 'Documentation', prefix: 'DOCS' },
  ]).errors, []);

  const errors = validateProjects([
    { id: 'app', name: 'Application', prefix: 'app' },
    { id: 'app', name: 'Second app', prefix: 'DOC' },
    { id: 'docs', name: 'Documentation', prefix: 'DOC' },
  ]).errors;
  assert.ok(errors.some((error) => /prefix "app" must be 2-5 uppercase letters/.test(error)));
  assert.ok(errors.some((error) => /duplicate id/.test(error)));
  assert.ok(errors.some((error) => /prefix "DOC" is also used by "app"/.test(error)));
});

test('window directory overrides cannot claim another workspace directory', () => {
  const workspaces = [{ id: 'left', displayName: 'Left', workDir: '/tmp/left' }, { id: 'right', displayName: 'Right', workDir: '/tmp/right' }];
  assert.ok(validateAgents([{ id: 'one', workspace: 'left', workDir: '/tmp/right' }], workspaces).errors.some(error => /same path/.test(error)));
  assert.ok(validateAgents([{ id: 'one', workspace: 'left', workDir: '/tmp/custom' }, { id: 'two', workspace: 'right', workDir: '/tmp/custom' }], workspaces).errors.some(error => /same path/.test(error)));
});
