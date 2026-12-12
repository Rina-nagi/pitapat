'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ClaudeRunner = require('../src/lib/runners/claude');
const PiRunner = require('../src/lib/runners/pi');
const assertPrivateFile = require('./assert-private-file');
const perms = require('./permission-fixture');
const {
  ATTACHED_NOTE, BASE_PROMPT, COMMON_HABITS, EMBEDDED_MANUAL, HARNESS_MANUAL, LEAD_BY_MODE, MANUAL_BY_MODE, MANUAL_DIR,
  MAIN_AGENT_PROMPT, OPENING_LINE, WORK_COMPANION_NOTE, SKILLS_DIR,
  buildAcpSystemPrompt, generatedManualPath, generatedPromptPath, renderManual,
} = require('../src/lib/runners/system-prompt');
const { COMPACT_KIND } = require('../src/lib/window-validation');
const COMPACT_KINDS = Object.values(COMPACT_KIND);

const SEAT_DIR = path.dirname(MANUAL_DIR);
const rendered = (file, claudeMd) => renderManual(fs.readFileSync(file), { claudeMd }).toString('utf8');
const residentManual = (claudeMd = true) => rendered(HARNESS_MANUAL, claudeMd);
const commonHabits = (claudeMd = true) => rendered(COMMON_HABITS, claudeMd);
const attachedManual = () => MANUAL_BY_MODE[COMPACT_KIND.WORK].map(file => fs.readFileSync(file, 'utf8'));
const { DOC_FILES, MAIN_AGENT_SWITCH, setMainAgentIncluded } = require('../src/lib/workspace-docs');
const { useMainAgent } = require('../src/lib/runners/main-agent-workspace');

function fixture(t, files = {}, { linkedWorkDir = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-system-prompt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const realWorkDir = path.join(root, 'work');
  fs.mkdirSync(realWorkDir);
  for (const [name, contents] of Object.entries(files)) {
    fs.writeFileSync(path.join(realWorkDir, name), contents);
  }
  const workDir = linkedWorkDir ? path.join(root, 'work-link') : realWorkDir;
  if (linkedWorkDir) fs.symlinkSync(realWorkDir, workDir, 'dir');
  const cfg = {
    id: 'window/one', runner: 'claude', workDir, compactKind: 'work',
    claudeHome: path.join(root, 'claude-home'), claudeHomeExplicit: true,
    permissions: 'never', localMcp: false, kimiCu: false,
    pi: {
      command: ['pi'], provider: 'fixture', model: 'fixture',
      sessionDir: path.join(root, 'sessions'), args: [], extensions: [],
    },
  };
  const createMcpConfig = () => ({
    claude(settings) {
      return { args: ['--settings', JSON.stringify(settings)] };
    },
    pi() { return { path: path.join(root, 'mcp.json'), serverNames: [] }; },
  });
  return { root, workDir, realWorkDir, cfg, createMcpConfig };
}

function flagValues(args, flag) {
  return args.filter((_, index) => args[index - 1] === flag);
}

function builtClaude(state) {
  const args = new ClaudeRunner(state.cfg, { createMcpConfig: state.createMcpConfig })
    .buildSpawnArgs().args;
  const file = flagValues(args, '--system-prompt-file');
  assert.equal(file.length, 1);
  assert.equal(args.includes('--append-system-prompt-file'), false);
  return {
    args,
    file: file[0],
    text: fs.readFileSync(file[0], 'utf8'),
    settings: JSON.parse(args[args.indexOf('--settings') + 1]),
  };
}

function builtPi(state) {
  const args = new PiRunner({ ...state.cfg, runner: 'pi' }, { createMcpConfig: state.createMcpConfig })
    .buildSpawnArgs().args;
  const file = flagValues(args, '--system-prompt');
  assert.equal(file.length, 1);
  return {
    args,
    file: file[0],
    text: fs.readFileSync(file[0], 'utf8'),
    append: flagValues(args, '--append-system-prompt'),
  };
}

function assertOrder(text, markers) {
  let previous = -1;
  for (const marker of markers) {
    const current = text.indexOf(marker);
    assert.ok(current > previous, `${marker} follows the preceding section`);
    previous = current;
  }
}

function joinedSections(sections) {
  return sections.filter(section => section.length > 0).join('\n\n');
}

for (const userState of ['missing', 'empty', 'ready']) {
  for (const baseState of ['missing', 'empty', 'ready']) {
    test(`Claude and Pi compose USER ${userState} with BASE-PROMPT ${baseState}`, t => {
      const files = { [DOC_FILES.system]: 'SYSTEM-SECTION' };
      if (userState !== 'missing') files[DOC_FILES.user] = userState === 'ready' ? 'USER-SECTION' : '';
      if (baseState !== 'missing') files[DOC_FILES.base] = baseState === 'ready' ? 'CUSTOM-BASE' : '';
      const state = fixture(t, files);
      const base = baseState === 'ready' ? 'CUSTOM-BASE' : fs.readFileSync(BASE_PROMPT, 'utf8');
      const persona = [
        fs.readFileSync(OPENING_LINE, 'utf8'),
        'SYSTEM-SECTION',
        ...(userState === 'ready' ? ['USER-SECTION'] : []),
      ];
      const claude = builtClaude(state);
      assert.equal(claude.text, joinedSections([...persona, base, commonHabits(), residentManual(), ...attachedManual()]));
      const pi = builtPi(state);
      assert.equal(pi.text, joinedSections(persona), 'Pi 不带第三段');
      assert.deepEqual(pi.append, [generatedManualPath(state.cfg), ...MANUAL_BY_MODE[COMPACT_KIND.WORK]]);
      assert.equal(fs.readFileSync(pi.append[0], 'utf8'), joinedSections([commonHabits(false), residentManual(false)]),
        'Pi 追加段第一格是不提 CLAUDE.md 的那一版习惯和常驻手册');
      const expected = joinedSections([...persona, commonHabits(false), residentManual(false), ...attachedManual()]);
      const acp = buildAcpSystemPrompt(state.cfg);
      assert.equal(acp.slice(0, expected.length), expected, 'ACP 不带第三段');
      assert.match(acp.slice(expected.length), /^\n\n长时间或可能长静默的命令用 App 的 background_run；[^\n]+$/);
    });
  }
}

for (const row of [
  {
    name: 'all three user files',
    files: { 'SYSTEM.md': 'S-PERSONA', 'AGENTS.md': 'A-WORK', 'CLAUDE.md': 'C-USER' },
    linkedWorkDir: true, claudeSystem: true, piAgents: true,
  },
  {
    name: 'only AGENTS.md', files: { 'AGENTS.md': 'A-WORK' },
    claudeSystem: false, piAgents: true,
  },
  {
    name: 'only CLAUDE.md', files: { 'CLAUDE.md': 'C-USER' },
    claudeSystem: false, piAgents: false,
  },
  {
    name: 'empty files', files: { 'SYSTEM.md': '', 'AGENTS.md': '', 'CLAUDE.md': '' },
    claudeSystem: false, piAgents: false,
  },
  {
    name: 'SYSTEM.md with pointer CLAUDE.md',
    files: { 'SYSTEM.md': 'S-PERSONA', 'AGENTS.md': 'A-WORK', 'CLAUDE.md': '@AGENTS.md\n' },
    claudeSystem: true, piAgents: true,
  },
  {
    name: 'pointer CLAUDE.md without AGENTS.md', files: { 'CLAUDE.md': '@AGENTS.md\n' },
    claudeSystem: false, piAgents: false,
  },
  {
    name: 'CLAUDE.md pointer plus user bytes',
    files: { 'AGENTS.md': 'A-WORK', 'CLAUDE.md': '@AGENTS.md\nC-USER' },
    claudeSystem: false, piAgents: true,
  },
  {
    name: 'CLAUDE.md pointer plus user bytes without AGENTS.md',
    files: { 'CLAUDE.md': '@AGENTS.md\nC-USER' },
    claudeSystem: false, piAgents: false,
  },
  {
    name: 'empty AGENTS.md without CLAUDE.md', files: { 'AGENTS.md': '' },
    claudeSystem: false, piAgents: false,
  },
  {
    name: 'empty AGENTS.md with user CLAUDE.md',
    files: { 'AGENTS.md': '', 'CLAUDE.md': 'C-USER' },
    claudeSystem: false, piAgents: false,
  },
  {
    name: 'empty AGENTS.md with pointer CLAUDE.md',
    files: { 'AGENTS.md': '', 'CLAUDE.md': '@AGENTS.md\n' },
    claudeSystem: false, piAgents: false,
  },
  {
    name: 'empty AGENTS.md with CLAUDE.md pointer plus user bytes',
    files: { 'AGENTS.md': '', 'CLAUDE.md': '@AGENTS.md\nC-USER' },
    claudeSystem: false, piAgents: false,
  },
  {
    name: 'neither instruction file', files: {},
    claudeSystem: false, piAgents: false,
  },
]) {
  test(`Claude and Pi read the ${row.name} table row without touching user files`, t => {
    const state = fixture(t, row.files, { linkedWorkDir: row.linkedWorkDir });
    const before = new Map();
    for (const name of Object.keys(row.files)) {
      const file = path.join(state.workDir, name);
      fs.utimesSync(file, new Date(1_000_000), new Date(1_000_000));
      before.set(name, { contents: fs.readFileSync(file), mtimeMs: fs.statSync(file).mtimeMs });
    }

    const claude = builtClaude(state);
    assertOrder(claude.text, [
      fs.readFileSync(OPENING_LINE, 'utf8').trim(),
      ...(row.claudeSystem ? ['S-PERSONA'] : []),
      fs.readFileSync(BASE_PROMPT, 'utf8').slice(0, 30),
      residentManual().slice(0, 30),
    ]);
    assert.equal(claude.text.includes('A-WORK'), false);
    assert.equal(claude.text.includes('C-USER'), false);
    assert.equal(claude.file, generatedPromptPath(state.cfg));
    assert.deepEqual(claude.settings.pluginConfigs, {
      'cc-plugin-agents-md@builtin': {
        options: { instructionFiles: 'claude-md-and-agents-md' },
      },
    });
    for (const directory of [state.workDir, state.realWorkDir]) {
      for (const name of ['AGENTS.md', 'CLAUDE.md']) {
        assert.equal(claude.settings.claudeMdExcludes.includes(path.join(directory, name)), false);
      }
    }

    const pi = builtPi(state);
    assertOrder(pi.text, [
      fs.readFileSync(OPENING_LINE, 'utf8').trim(),
      ...(row.claudeSystem ? ['S-PERSONA'] : []),
    ]);
    assert.equal(pi.text.includes('A-WORK'), false);
    assert.equal(pi.text.includes('C-USER'), false);
    assert.deepEqual(pi.append, [
      generatedManualPath(state.cfg),
      ...MANUAL_BY_MODE[COMPACT_KIND.WORK],
      ...(row.piAgents ? [path.join(state.workDir, 'AGENTS.md')] : []),
    ]);
    const acp = buildAcpSystemPrompt(state.cfg);
    assert.equal(acp.includes('A-WORK'), row.piAgents, 'ACP 接上非空的 AGENTS.md');
    assert.equal(acp.includes('C-USER'), false, 'ACP 不接 CLAUDE.md');
    if (row.piAgents) assertOrder(acp, ['A-WORK', '长时间或可能长静默的命令用 App 的 background_run']);

    for (const [name, original] of before) {
      const file = path.join(state.workDir, name);
      assert.deepEqual(fs.readFileSync(file), original.contents);
      assert.equal(fs.statSync(file).mtimeMs, original.mtimeMs);
    }
  });
}

test('USER.md and BASE-PROMPT.md follow readable symlinks in both generated prompts', t => {
  const state = fixture(t, { [DOC_FILES.system]: 'SYSTEM-SECTION' });
  const userTarget = path.join(state.root, 'user-source.md');
  const baseTarget = path.join(state.root, 'base-source.md');
  fs.writeFileSync(userTarget, 'LINKED-USER');
  fs.writeFileSync(baseTarget, 'LINKED-BASE');
  fs.symlinkSync(userTarget, path.join(state.workDir, DOC_FILES.user));
  fs.symlinkSync(baseTarget, path.join(state.workDir, DOC_FILES.base));
  const claude = builtClaude(state).text;
  assertOrder(claude, ['SYSTEM-SECTION', 'LINKED-USER', 'LINKED-BASE']);
  assert.equal(claude.includes(fs.readFileSync(BASE_PROMPT, 'utf8').slice(0, 30)), false);
  const pi = builtPi(state).text;
  assertOrder(pi, ['SYSTEM-SECTION', 'LINKED-USER']);
  assert.equal(pi.includes('LINKED-BASE'), false);
});

test('a BASE-PROMPT.md saved from an older factory version is carried as today\'s; one changed character is the user\'s own', t => {
  const older = fs.readFileSync(path.join(__dirname, 'fixtures', 'base-prompt-2026-11-19.md'), 'utf8');
  const plain = builtClaude(fixture(t)).text;
  const saved = builtClaude(fixture(t, { [DOC_FILES.base]: older })).text;
  assert.equal(saved, plain);
  assert.equal(saved.split('\n# 和人说话\n').length, 2, '「和人说话」只出现一次');
  const edited = `${older}。`;
  assert.ok(builtClaude(fixture(t, { [DOC_FILES.base]: edited })).text.includes(edited), '差一个字就照原文带');
});

test('a CLAUDE.md symlink to AGENTS.md is a pointer', t => {
  const state = fixture(t, { 'SYSTEM.md': 'S-PERSONA', 'AGENTS.md': 'A-WORK' });
  fs.symlinkSync('AGENTS.md', path.join(state.workDir, 'CLAUDE.md'));
  assert.deepEqual(builtPi(state).append, [
    generatedManualPath(state.cfg), ...MANUAL_BY_MODE[COMPACT_KIND.WORK], path.join(state.workDir, 'AGENTS.md'),
  ]);
  const claude = builtClaude(state);
  assert.equal(claude.text.includes('S-PERSONA'), true);
  assert.equal(claude.text.includes('A-WORK'), false);
});

test('Claude keeps the configured legacy prompt last and all argv values are paths', t => {
  const state = fixture(t, { 'SYSTEM.md': 'PERSONA-ORDER', 'legacy.md': 'LEGACY-LAST' });
  state.cfg.systemPromptFile = 'legacy.md';
  const built = builtClaude(state);
  assertOrder(built.text, [
    fs.readFileSync(OPENING_LINE, 'utf8').trim(), 'PERSONA-ORDER',
    fs.readFileSync(BASE_PROMPT, 'utf8').slice(0, 30),
    residentManual().slice(0, 30), ...attachedManual(), 'LEGACY-LAST',
  ]);
  assert.equal(built.args.includes('PERSONA-ORDER'), false);
  assert.equal(built.args.includes('LEGACY-LAST'), false);
});

test('generated prompts are private, rebuilt, never consumed as a source, and reject redirected directories', t => {
  const state = fixture(t, { 'SYSTEM.md': 'FIRST' });
  const first = builtClaude(state);
  const directory = path.dirname(first.file);
  assertPrivateFile(directory, () => assert.equal(fs.statSync(directory).mode & 0o777, 0o700));
  assertPrivateFile(first.file, () => assert.equal(fs.statSync(first.file).mode & 0o777, 0o600));
  fs.writeFileSync(first.file, 'STALE');
  fs.writeFileSync(path.join(state.workDir, 'SYSTEM.md'), 'SECOND');
  assert.equal(builtClaude(state).text.includes('SECOND'), true);
  assert.equal(fs.readFileSync(first.file, 'utf8').includes('STALE'), false);
  state.cfg.systemPromptFile = first.file;
  assert.throws(() => builtClaude(state), error => error.message.includes(first.file) && error.message.includes('generated file'));
  delete state.cfg.systemPromptFile;
  fs.rmSync(path.join(state.workDir, 'SYSTEM.md'));
  fs.symlinkSync(first.file, path.join(state.workDir, 'SYSTEM.md'));
  assert.throws(() => builtClaude(state), error => error.message.includes('SYSTEM.md') && error.message.includes('generated file'));

  const redirected = fixture(t, { 'SYSTEM.md': 'PRIVATE' });
  const outside = path.join(redirected.root, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(redirected.workDir, '.mousecrew'));
  assert.throws(() => builtClaude(redirected), /private prompt directory/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('a failed generated-prompt replacement preserves the old file and leaves no temporary file', t => {
  const state = fixture(t, { 'SYSTEM.md': 'OLD-PERSONA' });
  const first = builtClaude(state);
  const before = fs.readFileSync(first.file);
  fs.writeFileSync(path.join(state.workDir, 'SYSTEM.md'), 'NEW-PERSONA');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (target === first.file) throw Object.assign(new Error('replacement denied'), { code: 'EACCES' });
    return rename(source, target);
  });
  assert.throws(() => new ClaudeRunner(state.cfg, { createMcpConfig: state.createMcpConfig })
    .buildSpawnArgs(), error => error.message.includes(first.file) && error.message.includes('EACCES'));
  assert.deepEqual(fs.readFileSync(first.file), before);
  assert.deepEqual(fs.readdirSync(path.dirname(first.file)), [path.basename(first.file)]);
});

test('App-owned prompt source failures name only their paths', t => {
  for (const row of [
    { name: 'SYSTEM.md', files: { 'SYSTEM.md': 'PRIVATE-S' }, build: builtClaude },
    { name: 'SYSTEM.md', files: { 'SYSTEM.md': 'PRIVATE-S' }, build: builtPi },
    { name: DOC_FILES.user, files: { [DOC_FILES.user]: 'PRIVATE-U' }, build: builtClaude },
    { name: DOC_FILES.user, files: { [DOC_FILES.user]: 'PRIVATE-U' }, build: builtPi },
    { name: DOC_FILES.base, files: { [DOC_FILES.base]: 'PRIVATE-B' }, build: builtClaude },
    { name: 'AGENTS.md', files: { 'AGENTS.md': 'PRIVATE-A' }, build: builtPi },
    { name: 'AGENTS.md', files: { 'AGENTS.md': 'PRIVATE-A' }, build: state => buildAcpSystemPrompt(state.cfg) },
    { name: 'legacy.md', files: { 'legacy.md': 'PRIVATE-LEGACY' }, legacy: true, build: builtClaude },
  ]) {
    const state = fixture(t, row.files);
    if (row.legacy) state.cfg.systemPromptFile = row.name;
    const file = path.join(state.workDir, row.name);
    perms.restricting(file, 0o000, 0o600, () => {
      assert.throws(() => row.build(state), error => (
        error.message.includes(file) && !error.message.includes(row.files[row.name])
      ));
    });

    const access = fs.accessSync;
    t.mock.method(fs, 'accessSync', (target, ...args) => {
      if (target === file) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return access(target, ...args);
    });
    assert.throws(() => row.build(state), error => (
      error.message.includes(file) && error.message.includes('EACCES')
      && !error.message.includes(row.files[row.name])
    ));
    t.mock.restoreAll();

    fs.rmSync(file);
    fs.symlinkSync('missing-target', file);
    assert.throws(() => row.build(state), error => (
      error.message.includes(file) && error.message.includes('ENOENT')
      && !error.message.includes(row.files[row.name])
    ));
  }
});

test('USER.md and BASE-PROMPT.md reject directories and generated-file redirects where they are read', t => {
  for (const [name, builds] of [[DOC_FILES.user, [builtClaude, builtPi]], [DOC_FILES.base, [builtClaude]]]) {
    const directory = fixture(t);
    fs.mkdirSync(path.join(directory.workDir, name));
    for (const build of builds) {
      assert.throws(() => build(directory), error => error.message.includes(name) && error.message.includes('file'));
    }

    const redirected = fixture(t);
    const generated = builtClaude(redirected).file;
    fs.symlinkSync(generated, path.join(redirected.workDir, name));
    for (const build of builds) {
      assert.throws(() => build(redirected), error => (
        error.message.includes(name) && error.message.includes('generated file')
      ));
    }
  }
  const ignored = fixture(t);
  fs.mkdirSync(path.join(ignored.workDir, DOC_FILES.base));
  assert.doesNotThrow(() => builtPi(ignored), 'Pi 不读第三段，坏了也开得起来');
  assert.doesNotThrow(() => buildAcpSystemPrompt(ignored.cfg));
});

test('a prompt source deleted after discovery fails closed without exposing its contents', t => {
  const state = fixture(t, { 'SYSTEM.md': 'DELETE-ME-PRIVATE' });
  const file = path.join(state.workDir, 'SYSTEM.md');
  const stat = fs.statSync;
  t.mock.method(fs, 'statSync', (target, ...args) => {
    if (target === file) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    return stat(target, ...args);
  });
  assert.throws(() => builtClaude(state), error => (
    error.message.includes(file) && error.message.includes('ENOENT')
    && !error.message.includes('DELETE-ME-PRIVATE')
  ));
});

test('Pi rejects bad AGENTS.md sources while Claude leaves them to Claude Code', t => {
  const state = fixture(t, { 'AGENTS.md': 'PRIVATE-CONTENTS' });
  const agents = path.join(state.workDir, 'AGENTS.md');
  const access = fs.accessSync;
  t.mock.method(fs, 'accessSync', (file, ...args) => {
    if (file === agents) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return access(file, ...args);
  });
  assert.throws(() => builtPi(state), error => (
    error.message.includes(agents) && error.message.includes('EACCES')
    && !error.message.includes('PRIVATE-CONTENTS')
  ));
  assert.doesNotThrow(() => builtClaude(state));
  t.mock.restoreAll();

  fs.rmSync(agents);
  fs.mkdirSync(agents);
  assert.throws(() => builtPi(state), error => error.message.includes(agents) && error.message.includes('file'));
  assert.doesNotThrow(() => builtClaude(state));
  fs.rmSync(agents, { recursive: true });
  fs.symlinkSync('missing-target', agents);
  assert.throws(() => builtPi(state), error => error.message.includes(agents) && error.message.includes('ENOENT'));
  assert.doesNotThrow(() => builtClaude(state));
});

test('Claude and Pi both fail when the fixed opening line cannot be read', t => {
  const state = fixture(t, {});
  const stat = fs.statSync;
  t.mock.method(fs, 'statSync', (file, ...args) => {
    if (file === OPENING_LINE) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    return stat(file, ...args);
  });
  for (const build of [builtClaude, builtPi]) {
    assert.throws(() => build(state), error => (
      error.message.includes(OPENING_LINE) && error.message.includes('ENOENT')
    ));
  }
});

test('Pi refuses a configured system-prompt override but preserves later append prompts', t => {
  const state = fixture(t);
  state.cfg.pi.args = ['--append-system-prompt', 'outside.md'];
  const allowed = builtPi(state);
  assert.deepEqual(allowed.args.slice(-2), ['--append-system-prompt', 'outside.md']);
  for (const args of [['--system-prompt', 'outside.md'], ['--system-prompt=outside.md']]) {
    state.cfg.pi.args = args;
    assert.throws(() => builtPi(state), /window\/one.*pi\.args.*--system-prompt/);
  }
});

function fullPrompt(built) {
  return [built.text, ...built.append.map(file => fs.readFileSync(file, 'utf8'))].join('\n\n');
}

test('all three runners carry the resident manual, the seven attached chapters, and nothing else', t => {
  const state = fixture(t);
  const attached = new Set(EMBEDDED_MANUAL.map(file => path.basename(file)));
  assert.equal(attached.size, 7, '接在后面的就是七份');
  const every = fs.readdirSync(MANUAL_DIR).filter(name => name.endsWith('.md'));
  const prompts = {
    claude: builtClaude(state).text,
    pi: fullPrompt(builtPi(state)),
    acp: buildAcpSystemPrompt(state.cfg),
  };
  const rows = fs.readFileSync(HARNESS_MANUAL, 'utf8').match(/## 说明书目录\n([\s\S]*?)(?=\n## )/)[1]
    .split('\n').filter(line => line.startsWith('- '));
  assert.notEqual(rows.length, 0, '目录一行都没读到');
  for (const [runner, text] of Object.entries(prompts)) {
    assert.equal(text.includes('{{kit-seat}}'), false, `${runner} 里还留着没渲染的路径占位符`);
    assert.equal(text.includes('{{claude-md'), false, `${runner} 里还留着没渲染的 CLAUDE.md 二选一`);
    assert.ok(text.includes(residentManual(runner === 'claude')), `${runner} 里没有常驻那份`);
    for (const file of MANUAL_BY_MODE[COMPACT_KIND.WORK]) {
      assert.ok(text.includes(fs.readFileSync(file, 'utf8')), `${runner} 里没有 ${path.basename(file)} 的正文`);
    }
    for (const name of every.filter(name => !attached.has(name))) {
      assert.equal(text.includes(fs.readFileSync(path.join(MANUAL_DIR, name), 'utf8')), false,
        `${runner} 里不该有 ${name} 的正文`);
    }
    // 目录每一行在拼出来的提示里都变成这台机器上的绝对路径，指的还是同一份文件。
    const renderedRows = text.match(/## 说明书目录\n([\s\S]*?)(?=\n## )/)[1]
      .split('\n').filter(line => line.startsWith('- '));
    assert.equal(renderedRows.length, rows.length, `${runner} 的目录行数变了`);
    renderedRows.forEach((renderedRow, index) => {
      const [, relative] = rows[index].match(/`\{\{kit-seat\}\}\/([^`]+)`/) || [];
      const [, rendered] = renderedRow.match(/`([^`]+)`$/) || [];
      assert.ok(rendered, `${runner} 的目录里这一行认不出指的是哪个文件：${renderedRow}`);
      assert.equal(path.normalize(rendered), path.normalize(path.join(SEAT_DIR, relative)),
        `${runner} 的目录指的不是同一份文件：${renderedRow}`);
      assert.equal(path.isAbsolute(rendered), true, `${runner}: ${renderedRow}`);
      assert.ok(fs.existsSync(rendered), `${runner} 的目录指的文件不在：${renderedRow}`);
    });
  }
});

test('no window id can share a generated file with another window', () => {
  const workDir = os.tmpdir();
  const files = new Set();
  // `studio-manual` 的提示文件以前和 `studio` 的手册文件同名（B4）。
  for (const id of ['studio', 'studio-manual', 'manuals', 'manuals/studio', 'studio/manual']) {
    const cfg = { id, workDir };
    files.add(generatedPromptPath(cfg));
    files.add(generatedManualPath(cfg));
  }
  assert.equal(files.size, 10);
});

test('Claude may read the manual folder and the factory skills without an approval card', t => {
  const state = fixture(t);
  const { additionalDirectories } = builtClaude(state).settings.permissions;
  assert.deepEqual(additionalDirectories, [MANUAL_DIR, SKILLS_DIR]);
  for (const directory of additionalDirectories) {
    assert.equal(path.isAbsolute(directory), true);
    assert.equal(fs.statSync(directory).isDirectory(), true);
  }
  for (const entry of fs.readdirSync(SKILLS_DIR, { withFileTypes: true })) {
    assert.equal(entry.isDirectory() && entry.name.startsWith('mousecrew-'), true, entry.name);
  }
  assert.equal(additionalDirectories.includes(SEAT_DIR), false);
  assert.equal(additionalDirectories.includes(path.dirname(SEAT_DIR)), false);
  assert.equal(additionalDirectories.includes(path.dirname(MANUAL_DIR)), false);
});

const directoryRowCount = () => fs.readFileSync(HARNESS_MANUAL, 'utf8')
  .match(/## 说明书目录\n([\s\S]*?)(?=\n## )/)[1].split('\n').filter(line => line.startsWith('- ')).length;

test('the attachment table covers exactly the handoff modes', () => {
  assert.deepEqual(Object.keys(MANUAL_BY_MODE).sort(), [...COMPACT_KINDS].sort());
  assert.deepEqual(MANUAL_BY_MODE[COMPACT_KIND.WORK], [ATTACHED_NOTE, ...EMBEDDED_MANUAL]);
  for (const mode of [COMPACT_KIND.COMPANION, COMPACT_KIND.MIXED]) {
    assert.deepEqual(MANUAL_BY_MODE[mode], [], `${mode} 只留常驻那份和目录，一份都不接`);
  }
});

for (const mode of [COMPACT_KIND.COMPANION, COMPACT_KIND.MIXED]) {
  test(`a ${mode} window keeps the resident manual and the directory but attaches no chapter`, t => {
    const state = fixture(t);
    state.cfg.compactKind = mode;
    const note = fs.readFileSync(ATTACHED_NOTE, 'utf8').trim();
    const prompts = {
      claude: builtClaude(state).text,
      pi: fullPrompt(builtPi(state)),
      acp: buildAcpSystemPrompt(state.cfg),
    };
    for (const [runner, text] of Object.entries(prompts)) {
      assert.ok(text.includes(residentManual(runner === 'claude')), `${runner} 里没有常驻那份`);
      assert.equal(text.includes('{{kit-seat}}'), false, `${runner} 里还留着没渲染的路径占位符`);
      assert.equal(text.includes(note), false, `${runner} 里出现了只在接了七份时才说的那句`);
      for (const file of EMBEDDED_MANUAL) {
        assert.equal(text.includes(fs.readFileSync(file, 'utf8')), false,
          `${runner} 不该接 ${path.basename(file)} 的正文`);
      }
      const rows = text.match(/## 说明书目录\n([\s\S]*?)(?=\n## )/)[1]
        .split('\n').filter(line => line.startsWith('- '));
      assert.equal(rows.length, directoryRowCount(), `${runner} 的目录行少了`);
      for (const row of rows) {
        const [, rendered] = row.match(/`([^`]+)`$/) || [];
        assert.ok(rendered && path.isAbsolute(rendered) && fs.existsSync(rendered), `${runner}: ${row}`);
      }
    }
    assert.deepEqual(builtPi(state).append.filter(file => file.startsWith(SEAT_DIR)), []);
    assert.equal(builtPi(state).append[0], generatedManualPath(state.cfg));
  });
}

test('the lead table covers exactly the handoff modes and only work-companion gets the lead lines', () => {
  assert.deepEqual(Object.keys(LEAD_BY_MODE).sort(), [...COMPACT_KINDS].sort());
  assert.deepEqual(LEAD_BY_MODE[COMPACT_KIND.WORK], []);
  assert.deepEqual(LEAD_BY_MODE[COMPACT_KIND.COMPANION], []);
  assert.deepEqual(LEAD_BY_MODE[COMPACT_KIND.MIXED], [WORK_COMPANION_NOTE]);
});

const allThree = state => ({
  claude: builtClaude(state).text,
  pi: fullPrompt(builtPi(state)),
  acp: buildAcpSystemPrompt(state.cfg),
});

test('a work-companion window gets its lead lines after the persona and before everything after it', t => {
  const state = fixture(t, { [DOC_FILES.system]: '人格：只给这个测试用的一句。\n', [DOC_FILES.user]: '她：这个测试的用户资料。\n' });
  state.cfg.compactKind = COMPACT_KIND.MIXED;
  for (const [runner, text] of Object.entries(allThree(state))) {
    const claude = runner === 'claude';
    const lead = rendered(WORK_COMPANION_NOTE, claude);
    assert.equal(/\{\{/.test(lead), false);
    assert.equal(lead.includes('main-agent.md'), false, '那几行不再指主 agent 那份');
    const at = text.indexOf(lead);
    assert.notEqual(at, -1, `${runner} 里没有那几行`);
    assert.equal(text.indexOf(lead, at + 1), -1, `${runner} 里那几行出现了两次`);
    assert.ok(text.indexOf('她：这个测试的用户资料。') < at, `${runner}：那几行要在 USER.md 后面`);
    const next = claude ? fs.readFileSync(BASE_PROMPT, 'utf8') : commonHabits(false);
    assert.ok(at < text.indexOf(next), `${runner}：那几行要在后面几段前面`);
  }
  const pi = builtPi(state);
  assert.ok(fs.readFileSync(pi.file, 'utf8').includes(rendered(WORK_COMPANION_NOTE, false)), 'Pi 的那几行要在主提示文件里，不进 append');
  assert.deepEqual(pi.append.filter(file => file.startsWith(SEAT_DIR)), []);
});

for (const mode of [COMPACT_KIND.WORK, COMPACT_KIND.COMPANION]) {
  test(`a ${mode} window gets neither the lead lines nor the main-agent prompt`, t => {
    const state = fixture(t);
    state.cfg.compactKind = mode;
    const first = fs.readFileSync(WORK_COMPANION_NOTE, 'utf8').split('\n')[0];
    for (const [runner, text] of Object.entries(allThree(state))) {
      assert.equal(text.includes(first), false, `${runner} 不该有工作+陪伴那几行`);
      assert.equal(text.includes(fs.readFileSync(MAIN_AGENT_PROMPT, 'utf8')), false, `${runner} 不是主 agent，不该带主 agent 提示词`);
    }
  });
}

test('only Claude windows carry the third section or mention CLAUDE.md; the others carry AGENTS.md', t => {
  const baseOnly = fs.readFileSync(BASE_PROMPT, 'utf8').split('\n').find(line => line.includes('<system-reminder>'));
  assert.ok(baseOnly, '第三段里找不到那一句');
  const everyone = fs.readFileSync(COMMON_HABITS, 'utf8').split('\n').find(line => line.startsWith('- 授权的渗透测试'));
  assert.ok(everyone, '公共那层里找不到「安全」那一句');
  const files = { 'SYSTEM.md': 'S-PERSONA', 'AGENTS.md': 'A-ONLY-AGENTS', 'CLAUDE.md': 'C-ONLY-CLAUDE' };
  for (const [name, base] of [['App 自带的第三段', baseOnly], ['工作区 BASE-PROMPT.md', 'B-ONLY-WORKSPACE-BASE']]) {
    const state = fixture(t, { ...files, ...(base === baseOnly ? {} : { [DOC_FILES.base]: base }) });
    for (const [runner, text] of Object.entries(allThree(state))) {
      const claude = runner === 'claude';
      assert.equal(text.includes(base), claude, `${runner}：${name}`);
      assert.equal(text.includes(everyone), true, `${runner}：「安全」挪进了所有接法都带的那层`);
      assert.equal(text.includes('CLAUDE.md'), claude, `${runner}：整份提示里 CLAUDE.md 这个名字`);
      assert.equal(text.includes('A-ONLY-AGENTS'), !claude, `${runner}：工作区 AGENTS.md`);
      assert.equal(text.includes('C-ONLY-CLAUDE'), false, `${runner}：CLAUDE.md 的正文都由 Claude Code 自己读`);
    }
  }
});

function asMainAgent(t, workspace) {
  const current = { workspace };
  useMainAgent({ read: () => ({ workspace: current.workspace }) });
  t.after(() => useMainAgent(null));
  return current;
}

// 窗口另设目录时，窗口自己的目录里放一份相反的「带上」和一份诱饵正文：读错目录就会露出来。
function mainAgentState(t, { separate = false, mainAgent, include } = {}) {
  const state = fixture(t, { 'SYSTEM.md': 'S-PERSONA' });
  state.cfg.workspace = 'desk';
  state.cfg.workspaceDir = separate ? path.join(state.root, 'workspace') : state.workDir;
  fs.mkdirSync(state.cfg.workspaceDir, { recursive: true });
  if (mainAgent !== undefined) fs.writeFileSync(path.join(state.cfg.workspaceDir, DOC_FILES.mainAgent), mainAgent);
  if (include !== undefined) setMainAgentIncluded(state.cfg.workspaceDir, include);
  if (separate) {
    fs.writeFileSync(path.join(state.workDir, DOC_FILES.mainAgent), 'M-WINDOW-DIR');
    setMainAgentIncluded(state.workDir, include === undefined ? false : !include);
  }
  return state;
}

test('the main agent carries the factory main-agent prompt by default, right before the App habits', t => {
  const state = mainAgentState(t);
  asMainAgent(t, 'desk');
  const prompt = fs.readFileSync(MAIN_AGENT_PROMPT, 'utf8');
  for (const [runner, text] of Object.entries(allThree(state))) {
    const claude = runner === 'claude';
    assert.equal(text.indexOf(prompt), text.lastIndexOf(prompt), `${runner} 里主 agent 提示词出现了两次`);
    assertOrder(text, ['S-PERSONA', ...(claude ? [fs.readFileSync(BASE_PROMPT, 'utf8')] : []), prompt, commonHabits(claude)]);
  }
  assert.ok(builtPi(state).text.includes(prompt), 'Pi 的主 agent 提示词在主提示文件里');
});

test('main-agent prompt: switch off, another main agent, or a workspace MAIN-AGENT.md decide what is carried', t => {
  const prompt = fs.readFileSync(MAIN_AGENT_PROMPT, 'utf8');
  for (const row of [
    { name: '是主 agent、勾着', main: 'desk', app: true, own: false },
    { name: '是主 agent、去掉勾', main: 'desk', include: false, app: false, own: false },
    { name: '不是主 agent、勾着', main: 'other', include: true, app: false, own: false },
    { name: '不是主 agent、写了 MAIN-AGENT.md', main: 'other', own: false, app: false, mainAgent: 'M-ONLY-WORKSPACE' },
    { name: '是主 agent、写了 MAIN-AGENT.md', main: 'desk', own: true, app: false, mainAgent: 'M-ONLY-WORKSPACE' },
    { name: '是主 agent、MAIN-AGENT.md 空着', main: 'desk', own: false, app: true, mainAgent: '' },
  ]) {
    for (const separate of [false, true]) {
      const name = `${row.name}${separate ? '（窗口另设目录）' : ''}`;
      const state = mainAgentState(t, { separate, mainAgent: row.mainAgent, include: row.include });
      asMainAgent(t, row.main);
      for (const [runner, text] of Object.entries(allThree(state))) {
        assert.equal(text.includes(prompt), row.app, `${runner}：${name}：出厂那份`);
        assert.equal(text.includes('M-ONLY-WORKSPACE'), row.own, `${runner}：${name}：工作区那份`);
        assert.equal(text.includes('M-WINDOW-DIR'), false, `${runner}：${name}：读了窗口目录那份`);
      }
    }
  }
});

test('changing the main agent or its switch reaches the next prompt of the same window without a restart', t => {
  const state = mainAgentState(t);
  const current = asMainAgent(t, 'other');
  const prompt = fs.readFileSync(MAIN_AGENT_PROMPT, 'utf8');
  assert.equal(builtClaude(state).text.includes(prompt), false);
  current.workspace = 'desk';
  assert.equal(builtClaude(state).text.includes(prompt), true);
  assert.equal(builtPi(state).text.includes(prompt), true);
  setMainAgentIncluded(state.cfg.workspaceDir, false);
  assert.equal(builtClaude(state).text.includes(prompt), false);
  assert.equal(buildAcpSystemPrompt(state.cfg).includes(prompt), false);
  const switchFile = path.join(state.cfg.workspaceDir, MAIN_AGENT_SWITCH);
  fs.writeFileSync(switchFile, 'not json');
  assert.throws(() => builtClaude(state), error => error.message.includes(switchFile));
  current.workspace = 'other';
  assert.doesNotThrow(() => builtClaude(state), '不是主 agent 时不读那份勾');
});

test('a work window still attaches the note and the seven chapters in that order', t => {
  const state = fixture(t);
  const built = builtPi(state);
  assert.deepEqual(built.append.filter(file => file.startsWith(SEAT_DIR)),
    [ATTACHED_NOTE, ...EMBEDDED_MANUAL]);
  assert.equal(built.append[0], generatedManualPath(state.cfg));
  assert.ok(builtClaude(state).text.includes(fs.readFileSync(ATTACHED_NOTE, 'utf8')));
});

test('an unknown or missing compactKind stops before any prompt file is written', t => {
  const state = fixture(t);
  const directory = path.dirname(generatedPromptPath(state.cfg));
  for (const value of ['work-and-companion', undefined]) {
    state.cfg.compactKind = value;
    assert.throws(() => builtClaude(state), /compactKind/);
    assert.throws(() => builtPi(state), /compactKind/);
    assert.throws(() => buildAcpSystemPrompt(state.cfg), /compactKind/);
    assert.equal(fs.existsSync(directory) ? fs.readdirSync(directory).length : 0, 0,
      `表外的值不该写出任何提示文件（${value}）`);
  }
});
