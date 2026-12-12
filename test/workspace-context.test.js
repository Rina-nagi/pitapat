const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ClaudeRunner = require('../src/lib/runners/claude');
const PiRunner = require('../src/lib/runners/pi');
const { ancestorMemoryExcludes } = require('../src/lib/runners/claude-memory-excludes');
const {
  OPENING_LINE, ATTACHED_NOTE, BASE_PROMPT, COMMON_HABITS, EMBEDDED_MANUAL, HARNESS_MANUAL, generatedManualPath, renderManual,
} = require('../src/lib/runners/system-prompt');
const residentManual = () => [COMMON_HABITS, HARNESS_MANUAL]
  .map(file => renderManual(fs.readFileSync(file), { claudeMd: false }).toString('utf8')).join('\n\n');
const { validateExtraArgs } = require('../kit/launch-options.mjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-context-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workDir = path.join(root, 'outer', 'ws');
  fs.mkdirSync(workDir, { recursive: true });
  return { root, cfg: {
    id: 'context-test', workDir, claudeHome: path.join(root, 'home', '.claude'),
    claudeHomeExplicit: true, localMcp: false, kimiCu: false, permissions: 'never',
    compactKind: 'work',
    pi: { command: ['pi'], provider: 'fixture', model: 'fixture',
      sessionDir: path.join(root, 'sessions'), args: [], extensions: [] },
  } };
}

function settings(cfg) {
  const processAccess = [cfg.browserMcp, cfg.imageMcp, cfg.replyAttachmentMcp, cfg.crewMcp, cfg.todoMcp]
    .some(Boolean)
    ? {
      token: 'context-scoped-token',
      configDirectory: path.join(path.dirname(cfg.workDir), 'mcp-context-test'),
    }
    : undefined;
  const args = new ClaudeRunner(cfg)
    .buildSpawnArgs(null, null, undefined, undefined, undefined, processAccess).args;
  assert.equal(args.filter(value => value === '--settings').length, 1);
  return JSON.parse(args[args.indexOf('--settings') + 1]);
}

test('Claude excludes four strict-ancestor instruction files but keeps workspace and user files', t => {
  const { cfg } = fixture(t);
  const immediate = path.dirname(cfg.workDir);
  fs.mkdirSync(path.join(immediate, '.claude'));
  for (const name of ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.claude/AGENTS.md']) {
    fs.writeFileSync(path.join(immediate, name), `ancestor ${name}`);
  }
  fs.writeFileSync(path.join(cfg.workDir, 'CLAUDE.md'), 'WORKSPACE-C');
  fs.writeFileSync(path.join(cfg.workDir, 'AGENTS.md'), 'WORKSPACE-A');
  const value = settings(cfg);
  const excluded = value.claudeMdExcludes;
  assert.deepEqual(value.pluginConfigs, {
    'cc-plugin-agents-md@builtin': {
      options: { instructionFiles: 'claude-md-and-agents-md' },
    },
  });
  let directory = path.dirname(fs.realpathSync(cfg.workDir));
  while (true) {
    for (const name of ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.claude/AGENTS.md']) {
      assert.ok(excluded.includes(path.join(directory, name)), `${directory}/${name}`);
    }
    const parent = path.dirname(directory);
    if (directory === parent) break;
    directory = parent;
  }
  assert.ok(!excluded.includes(path.join(cfg.workDir, 'CLAUDE.md')));
  assert.ok(!excluded.includes(path.join(cfg.workDir, 'AGENTS.md')));
  assert.ok(!excluded.includes(path.join(cfg.claudeHome, 'CLAUDE.md')));
});

test('Claude combines memory exclusions and tool permissions in one settings value, with no MCP deny lists even when the workspace has a .mcp.json', t => {
  const { root, cfg } = fixture(t);
  fs.writeFileSync(path.join(cfg.workDir, '.mcp.json'), JSON.stringify({ mcpServers: {
    unselected: { command: 'unused' },
  } }));
  const tokenFile = path.join(root, 'token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'fixture-token' }), { mode: 0o600 });
  cfg.browserMcp = { url: 'http://127.0.0.1:1234/mcp', tokenFile };
  const value = settings(cfg);
  assert.ok(value.claudeMdExcludes.length > 0);
  assert.equal(Object.hasOwn(value, 'deniedMcpServers'), false);
  assert.equal(Object.hasOwn(value, 'disabledMcpjsonServers'), false);
  assert.equal(JSON.stringify(value).includes('unselected'), false);
  assert.ok(value.permissions.allow.includes('mcp__mousecrew_browser__snapshot'));
});

test('Claude handles filesystem root, a home workspace and an external volume without recursive globs', t => {
  const { cfg } = fixture(t);
  assert.deepEqual(ancestorMemoryExcludes({ ...cfg, workDir: path.parse(cfg.workDir).root }), []);
  for (const workDir of [path.dirname(cfg.claudeHome), path.resolve('/Volumes/External/team/ws')]) {
    const excluded = ancestorMemoryExcludes({ ...cfg, workDir });
    for (const name of ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.claude/AGENTS.md']) {
      assert.ok(excluded.includes(path.join(path.dirname(workDir), name)));
      assert.ok(!excluded.includes(path.join(workDir, name)));
    }
    assert.ok(!excluded.some(value => value.includes('**')));
  }
  const excluded = ancestorMemoryExcludes({ ...cfg, workDir: path.join(cfg.claudeHome, 'ws') });
  assert.ok(!excluded.includes(path.join(cfg.claudeHome, 'CLAUDE.md')));
});

test('Claude covers real and symlink ancestors using unescaped paths with spaces and brackets', t => {
  const { root, cfg } = fixture(t);
  const actual = path.join(root, 'real [draft]', 'ws');
  fs.mkdirSync(actual, { recursive: true });
  const alias = path.join(root, 'shortcut');
  fs.symlinkSync(actual, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const excluded = settings({ ...cfg, workDir: alias }).claudeMdExcludes;
  for (const name of ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.claude/AGENTS.md']) {
    assert.ok(excluded.includes(path.join(root, name)), `literal ancestor ${name}`);
    assert.ok(excluded.includes(path.join(fs.realpathSync(root), 'real [draft]', name)), `real ancestor ${name}`);
    assert.ok(!excluded.includes(path.join(actual, name)), `workspace ${name}`);
  }
});

test('Pi replaces its system prompt without the Claude base prompt, appends local instructions, and does not discover parents', t => {
  const { cfg } = fixture(t);
  const system = path.join(cfg.workDir, 'SYSTEM.md');
  const instructions = path.join(cfg.workDir, 'AGENTS.md');
  fs.writeFileSync(system, 'SYSTEM_ONLY_MARKER');
  fs.writeFileSync(instructions, 'LOCAL_ONLY_MARKER');
  fs.writeFileSync(path.join(path.dirname(cfg.workDir), 'AGENTS.md'), 'PARENT_MARKER');
  const args = new PiRunner(cfg).buildSpawnArgs().args;
  assert.equal(args.filter(value => value === '--no-context-files').length, 1);
  const prompt = args[args.indexOf('--system-prompt') + 1];
  assert.equal(args.filter(value => value === '--system-prompt').length, 1);
  assert.deepEqual(args.filter((_, index) => args[index - 1] === '--append-system-prompt'), [
    generatedManualPath(cfg), ATTACHED_NOTE, ...EMBEDDED_MANUAL, instructions,
  ]);
  const text = fs.readFileSync(prompt, 'utf8');
  assert.equal(fs.readFileSync(generatedManualPath(cfg), 'utf8'), residentManual());
  assert.ok(text.includes(fs.readFileSync(OPENING_LINE, 'utf8').trim()));
  assert.ok(text.includes('SYSTEM_ONLY_MARKER'));
  assert.ok(!text.includes('LOCAL_ONLY_MARKER'));
  assert.ok(!text.includes(fs.readFileSync(BASE_PROMPT, 'utf8').slice(0, 30)));
  assert.ok(!text.includes('PARENT_MARKER'));
  assert.ok(!args.join(' ').includes('LOCAL_ONLY_MARKER'));
  assert.ok(!args.includes(path.join(path.dirname(cfg.workDir), 'AGENTS.md')));
});

test('a symlink pointing back to an ancestor does not exclude the real workspace itself', t => {
  const { root, cfg } = fixture(t);
  const alias = path.join(cfg.workDir, 'back-to-root');
  fs.symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const excluded = settings({ ...cfg, workDir: alias }).claudeMdExcludes;
  assert.ok(!excluded.includes(path.join(root, 'CLAUDE.md')));
  assert.ok(!excluded.includes(path.join(fs.realpathSync(root), 'CLAUDE.local.md')));
});

test('Pi keeps discovery disabled for differently shaped writable workspaces', t => {
  const { root, cfg } = fixture(t);
  for (const name of ['root', 'home/work', 'Volumes/External/seat']) {
    const workDir = path.join(root, name);
    fs.mkdirSync(workDir, { recursive: true });
    const runner = new PiRunner({ ...cfg, workDir }, {
      createMcpConfig: () => ({ pi: () => ({ path: 'fixture-mcp.json', serverNames: [] }) }),
    });
    assert.ok(runner.buildSpawnArgs().args.includes('--no-context-files'));
  }
});

test('Pi supports missing or empty workspace instructions but fails explicitly on a non-file', t => {
  const { cfg } = fixture(t);
  const runner = new PiRunner(cfg);
  const without = runner.buildSpawnArgs().args;
  assert.ok(without.includes('--no-context-files'));
  assert.deepEqual(without.filter((_, index) => without[index - 1] === '--append-system-prompt'),
    [generatedManualPath(cfg), ATTACHED_NOTE, ...EMBEDDED_MANUAL]);
  const instructions = path.join(cfg.workDir, 'AGENTS.md');
  fs.writeFileSync(instructions, '');
  const empty = runner.buildSpawnArgs().args;
  assert.equal(fs.readFileSync(empty[empty.indexOf('--system-prompt') + 1], 'utf8'),
    fs.readFileSync(OPENING_LINE, 'utf8'));
  fs.unlinkSync(instructions);
  fs.mkdirSync(instructions);
  assert.throws(() => runner.buildSpawnArgs(), /must be a file/);
});

test('context-loading arguments are reserved by the app', () => {
  for (const args of [['--no-context-files'], ['-nc'], ['--append-system-prompt', 'outside.md']]) {
    assert.throws(() => validateExtraArgs(args), /managed by the app/);
  }
});

for (const prompt of [OPENING_LINE, COMMON_HABITS, HARNESS_MANUAL, ATTACHED_NOTE, ...EMBEDDED_MANUAL]) {
  test(`Pi fails with the exact missing factory prompt: ${path.basename(prompt)}`, t => {
    const { cfg } = fixture(t);
    const lstat = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (target, ...args) => {
      if (target === prompt) throw Object.assign(new Error('missing fixture file'), { code: 'ENOENT' });
      return lstat(target, ...args);
    });
    assert.throws(() => new PiRunner(cfg).buildSpawnArgs(), error => error.message.includes(prompt) && error.message.includes('ENOENT'));
  });
}

test('Pi refuses a directory or unreadable file in place of a required factory prompt', t => {
  const { cfg } = fixture(t);
  const prompt = HARNESS_MANUAL;
  const stat = fs.statSync;
  const mock = t.mock.method(fs, 'statSync', (target, ...args) => target === prompt ? { isFile: () => false } : stat(target, ...args));
  assert.throws(() => new PiRunner(cfg).buildSpawnArgs(), error => error.message.includes(prompt) && error.message.includes('file'));
  mock.mock.restore();
  const access = fs.accessSync;
  t.mock.method(fs, 'accessSync', (target, ...args) => {
    if (target === prompt) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    return access(target, ...args);
  });
  assert.throws(() => new PiRunner(cfg).buildSpawnArgs(), error => error.message.includes(prompt) && error.message.includes('EACCES'));
});

test('Pi adds only the current workspace skill directory and leaves missing directories unchanged', t => {
  const { root, cfg } = fixture(t);
  const before = new PiRunner(cfg).buildSpawnArgs().args;
  assert.ok(!before.includes('--skill'));
  fs.mkdirSync(path.join(path.dirname(cfg.workDir), '.agents', 'skills'), { recursive: true });
  assert.deepEqual(new PiRunner(cfg).buildSpawnArgs().args, before);
  const skills = path.join(cfg.workDir, '.agents', 'skills');
  fs.mkdirSync(skills, { recursive: true });
  const after = new PiRunner(cfg).buildSpawnArgs().args;
  const at = after.indexOf('--skill');
  assert.ok(at >= 0); assert.equal(after[at + 1], skills);
  assert.deepEqual([...after.slice(0, at), ...after.slice(at + 2)], before);
  assert.ok(!after.includes('--approve')); assert.ok(!after.includes('-a'));
});

test('Pi follows a workspace skill directory symlink, and ignores a dangling link', t => {
  const { root, cfg } = fixture(t);
  const target = path.join(root, 'external-skills'); fs.mkdirSync(target);
  const skills = path.join(cfg.workDir, '.agents', 'skills'); fs.mkdirSync(path.dirname(skills));
  fs.symlinkSync(target, skills, process.platform === 'win32' ? 'junction' : 'dir');
  const args = new PiRunner(cfg).buildSpawnArgs().args;
  assert.equal(args[args.indexOf('--skill') + 1], skills);
  fs.rmdirSync(target);
  assert.ok(!new PiRunner(cfg).buildSpawnArgs().args.includes('--skill'));
});

test('explicit user skill paths remain additive content options without enabling project trust', () => {
  assert.deepEqual(validateExtraArgs(['--skill', '/selected/skills']), ['--skill', '/selected/skills']);
  for (const flag of ['--approve', '-a', '--extension', '-e']) assert.throws(() => validateExtraArgs([flag]), /managed by the app/);
});
