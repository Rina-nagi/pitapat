const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const claudeProjectDirectory = require('../kit/import/claudeProjectDirectory');
const decodeClaudeProjectDirectory = require('../kit/import/decodeClaudeProjectDirectory');
const readCodexSessionCwd = require('../kit/import/readCodexSessionCwd');
const withDeadline = require('../kit/import/withDeadline');
const createProjectCandidates = require('../src/lib/project-candidates');
const ProjectDiscoveryConsent = require('../src/lib/project-discovery-consent');
const { gitMainRepo } = require('../src/lib/git-main-repo');
const perms = require('./permission-fixture');
const { git, createRepo, writeCodex } = require('./project-discovery-helpers.cjs');

test('project discovery consent is atomic, exact, and corrupt state becomes unasked with a code-only log', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-project-consent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'state', 'project-discovery.json');
  const logs = [];
  const consent = new ProjectDiscoveryConsent({ file, log: row => logs.push(row) });

  assert.equal(consent.read(), 'unasked');
  for (const invalid of [null, {}, { allow: 'yes' }, { allow: true, extra: true }]) {
    assert.throws(() => consent.write(invalid), { code: 'invalid_discovery_consent', statusCode: 400 });
  }
  assert.equal(fs.existsSync(file), false);
  assert.equal(consent.write({ allow: true }), 'yes');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { allow: true });
  assert.equal(consent.read(), 'yes');
  assert.equal(consent.write({ allow: false }), 'no');
  assert.equal(consent.read(), 'no');

  fs.writeFileSync(file, '{bad json');
  assert.equal(consent.read(), 'unasked');
  fs.writeFileSync(file, JSON.stringify({ allow: true, extra: true }));
  assert.equal(consent.read(), 'unasked');
  assert.deepEqual(logs, [{ code: 'invalid_json' }, { code: 'invalid_shape' }]);
});

test('Claude project directory decoding reports every live answer, including dot and Chinese paths', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-claude-decode-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const unique = path.join(root, '.config', '中文项目');
  fs.mkdirSync(unique, { recursive: true });
  assert.deepEqual(await decodeClaudeProjectDirectory(claudeProjectDirectory(unique)), [unique]);

  const first = path.join(root, 'a-b', 'c');
  const second = path.join(root, 'a', 'b-c');
  fs.mkdirSync(first, { recursive: true });
  fs.mkdirSync(second, { recursive: true });
  assert.equal(claudeProjectDirectory(first), claudeProjectDirectory(second));
  assert.deepEqual((await decodeClaudeProjectDirectory(claudeProjectDirectory(first))).sort(), [first, second].sort());
  assert.deepEqual(await decodeClaudeProjectDirectory(claudeProjectDirectory(path.join(root, 'gone'))), []);
});

let windowsDrives;
function localWindowsDrives() {
  if (!windowsDrives) {
    windowsDrives = [];
    for (let code = 'A'.charCodeAt(0); code <= 'Z'.charCodeAt(0); code += 1) {
      const root = `${String.fromCharCode(code)}:\\`;
      if (fs.existsSync(root)) windowsDrives.push(root);
    }
  }
  return windowsDrives;
}

function withDriveLetter(name, letter) {
  return `${letter}${name.slice(1)}`;
}

test('Claude project directory decoding starts at the drive in the name instead of the current drive', {
  skip: process.platform !== 'win32' && '只有 Windows 上才有「后台当前盘」和目录所在盘不是同一个盘这回事；POSIX 照旧从 / 起',
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-claude-drive-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  const drives = localWindowsDrives();
  const elsewhere = drives.find(drive => drive !== path.parse(project).root);
  if (!elsewhere) {
    t.skip(`这台机器查到的盘是 ${drives.join(' ') || '无'}，一个都不在别的盘上，造不出「后台当前盘 ≠ 目录所在盘」`);
    return;
  }
  const before = process.cwd();
  t.after(() => process.chdir(before));
  process.chdir(elsewhere);
  const decoded = await decodeClaudeProjectDirectory(claudeProjectDirectory(project));
  assert.equal(decoded.length, 1);
  assert.equal(decoded[0].toLowerCase(), project.toLowerCase());
});

test('Claude project directory decoding accepts either drive-letter case and a name written in another case', {
  skip: process.platform !== 'win32' && 'Windows 的目录名带着盘符、整串比对不分大小写；POSIX 从 / 起逐字比',
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-claude-case-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'case-probe');
  fs.mkdirSync(project);
  const name = claudeProjectDirectory(project);
  const upper = await decodeClaudeProjectDirectory(withDriveLetter(name, name[0].toUpperCase()));
  for (const spelling of [withDriveLetter(name, name[0].toLowerCase()), name.toUpperCase()]) {
    const decoded = await decodeClaudeProjectDirectory(spelling);
    assert.equal(decoded.length, 1);
    assert.equal(decoded[0], upper[0]);
    assert.equal(decoded[0].toLowerCase(), project.toLowerCase());
  }
});

test('Claude project directory decoding returns nothing for a name that is not a local drive path', {
  skip: process.platform !== 'win32' && '这一格守的是 Windows 上「名字开头不是盘符就不碰」；POSIX 从 / 起本来就走不到网络路径',
}, async () => {
  const started = Date.now();
  assert.deepEqual(await decodeClaudeProjectDirectory('--server-share-x'), []);
  assert.ok(Date.now() - started < 3000, `解码花了 ${Date.now() - started}ms`);
});

test('discovery lists a Claude project whose folder name spells the drive letter in lower case', {
  skip: process.platform !== 'win32' && 'Windows 上 Claude 的目录名带盘符，盘符大小写才影响认不认得出；POSIX 从 / 起逐字比',
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-claude-discover-case-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = createRepo(path.join(root, 'discovered'));
  const claudeHome = path.join(root, 'claude');
  const folder = withDriveLetter(claudeProjectDirectory(repo), repo[0].toLowerCase());
  fs.mkdirSync(path.join(claudeHome, 'projects', folder), { recursive: true });
  const result = await createProjectCandidates({
    getWorkspaces: () => [], getAgents: () => [], projects: { attachedRepos: () => [] },
    homeDir: path.join(root, 'home'),
    env: { CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: path.join(root, 'codex') },
  }).discover('yes');
  assert.deepEqual(result.candidates.map(candidate => candidate.repo), [repo]);
  assert.deepEqual(result.candidates[0].sources, ['claude-code']);
  assert.deepEqual(result.skipped, []);
});

test('discovery leaves out a repository attached with a lower-case drive letter', {
  skip: process.platform !== 'win32' && '盘符只有 Windows 有；换大小写挂仓的两条路要回同一串这件事由 test/git-main-repo.test.js 那格守',
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-claude-attached-case-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = createRepo(path.join(root, 'attached'));
  const claudeHome = path.join(root, 'claude');
  const folder = withDriveLetter(claudeProjectDirectory(repo), repo[0].toLowerCase());
  fs.mkdirSync(path.join(claudeHome, 'projects', folder), { recursive: true });
  const result = await createProjectCandidates({
    getWorkspaces: () => [], getAgents: () => [],
    projects: { attachedRepos: () => [gitMainRepo(withDriveLetter(repo, repo[0].toLowerCase()))] },
    homeDir: path.join(root, 'home'),
    env: { CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: path.join(root, 'codex') },
  }).discover('yes');
  assert.deepEqual(result.candidates, []);
});

test('Claude project directory decoding answers a drive root only while that drive is there', {
  skip: process.platform !== 'win32' && '盘符只有 Windows 有；POSIX 从 / 起，没有「盘根的名字」这回事',
}, async (t) => {
  const drives = localWindowsDrives();
  const present = new Set(drives.map(drive => drive[0].toUpperCase()));
  const missing = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').find(letter => !present.has(letter));
  if (!missing) {
    t.skip(`这台机器 26 个盘符都查得到（${drives.join(' ')}）`);
    return;
  }
  const errors = [];
  const onError = code => errors.push(code);
  for (const name of [`${missing}--`, `${missing.toLowerCase()}--`, `${missing}--missing`]) {
    assert.deepEqual(await decodeClaudeProjectDirectory(name, { onError }), []);
  }
  assert.deepEqual(errors, []);
  const root = path.parse(os.tmpdir()).root;
  assert.deepEqual(await decodeClaudeProjectDirectory(claudeProjectDirectory(root), { onError }), [root]);
  assert.deepEqual(errors, []);
});

test('Codex metadata reading stops after one bounded line and returns only cwd plus timestamp', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-codex-first-line-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'session.jsonl');
  const marker = 'PRIVATE-SECOND-LINE-MARKER';
  fs.writeFileSync(file, `${JSON.stringify({
    type: 'session_meta',
    payload: {
      cwd: '/work/project', timestamp: '2026-10-23T00:00:00Z',
      git: { remote: 'https://secret.example/repo.git' }, base_instructions: 'private',
    },
  })}\n${marker}${'x'.repeat(10 * 1024 * 1024)}`);
  const originalOpen = fs.promises.open;
  let bytesRead = 0;
  fs.promises.open = async (...args) => {
    const handle = await originalOpen(...args);
    return {
      async read(...readArgs) {
        const result = await handle.read(...readArgs);
        bytesRead += result.bytesRead;
        return result;
      },
      close: () => handle.close(),
    };
  };
  try {
    assert.deepEqual(await readCodexSessionCwd(file), {
      cwd: '/work/project', timestamp: '2026-10-23T00:00:00Z',
    });
  } finally {
    fs.promises.open = originalOpen;
  }
  assert.ok(bytesRead <= 256 * 1024 + 1);

  const tooLong = path.join(root, 'too-long.jsonl');
  fs.writeFileSync(tooLong, 'x'.repeat(256 * 1024 + 1));
  await assert.rejects(readCodexSessionCwd(tooLong), { code: 'first_line_too_long' });
  const wrongType = path.join(root, 'wrong.jsonl');
  fs.writeFileSync(wrongType, JSON.stringify({ type: 'event_msg', payload: { cwd: '/private' } }));
  assert.equal(await readCodexSessionCwd(wrongType), null);
});

test('a slow Codex metadata open stops at the shared deadline', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-codex-deadline-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'session_meta', payload: { cwd: root } })}\n`);
  const originalOpen = fs.promises.open;
  fs.promises.open = (...args) => new Promise(resolve => setTimeout(
    () => resolve(originalOpen(...args)), 300,
  ));
  t.after(() => { fs.promises.open = originalOpen; });

  const started = Date.now();
  await assert.rejects(readCodexSessionCwd(file, { deadline: started + 50 }),
    { code: 'source_timeout' });
  assert.ok(Date.now() - started < 150);
});

test('a source timeout is not reported while the shared clock still shows time left', async () => {
  let lag = 0;
  const now = () => Date.now() - lag;
  const deadline = Date.now() + 20;
  const pending = withDeadline(() => {
    lag = 30;
    return new Promise(() => {});
  }, { deadline, now });
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, 'source_timeout');
    assert.ok(now() >= deadline, `timed out with ${deadline - now()}ms still on the clock`);
    return true;
  });
});

test('unasked, denied consent, and unreadable machine identity do not touch CLI directories', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-project-private-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const claudeHome = path.join(root, 'claude');
  const codexHome = path.join(root, 'codex');
  fs.mkdirSync(path.join(claudeHome, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
  const realClaudeHome = fs.realpathSync(claudeHome);
  const realCodexHome = fs.realpathSync(codexHome);
  const originalReadDir = fs.promises.readdir;
  fs.promises.readdir = (directory, ...args) => {
    if ([claudeHome, codexHome, realClaudeHome, realCodexHome]
      .some(rootPath => String(directory).startsWith(rootPath))) {
      const error = new Error('CLI directory was touched');
      error.code = 'EACCES';
      return Promise.reject(error);
    }
    return originalReadDir(directory, ...args);
  };
  try {
    const common = {
      getWorkspaces: () => [], getAgents: () => [], homeDir: path.join(root, 'home'),
      env: { CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome },
    };
    const service = createProjectCandidates({ ...common, projects: { attachedRepos: () => [] } });
    assert.deepEqual(await service.discover('unasked'), { consent: 'unasked', homeDir: common.homeDir, candidates: [], skipped: [] });
    assert.deepEqual(await service.discover('no'), { consent: 'no', homeDir: common.homeDir, candidates: [], skipped: [] });
    assert.deepEqual(await service.discover('yes'), {
      consent: 'yes', homeDir: common.homeDir, candidates: [], skipped: [
        { source: 'claude-code', reason: 'denied', count: 1 },
        { source: 'codex', reason: 'denied', count: 1 },
      ],
    });
    const unreadable = createProjectCandidates({
      ...common, projects: { attachedRepos: () => null },
    });
    assert.deepEqual(await unreadable.discover('yes'), {
      consent: 'yes', homeDir: common.homeDir, candidates: [],
      skipped: [{ source: 'registry', reason: 'machine-unreadable', count: 1 }],
    });
  } finally {
    fs.promises.readdir = originalReadDir;
  }
});

test('project candidates merge main/worktree sources, inspect Claude by stat only, and apply every exclusion', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = createRepo(path.join(root, 'home'));
  const workspaceRoot = path.join(homeDir, 'mousecrew');
  const dataDir = path.join(root, 'data');
  const projectsDir = path.join(dataDir, 'projects');
  const external = path.join(root, 'external');
  const main = createRepo(path.join(external, 'main'));
  const worktree = path.join(external, 'worktree');
  git(main, 'worktree', 'add', '-q', '-b', 'candidate-worktree', worktree);
  const mainNested = path.join(main, 'nested');
  const worktreeNested = path.join(worktree, 'nested');
  fs.mkdirSync(mainNested);
  fs.mkdirSync(worktreeNested);
  const claudeRepo = createRepo(path.join(external, 'claude-repo'));
  const claudeNullRepo = createRepo(path.join(external, 'claude-null-repo'));
  const codexRepo = createRepo(path.join(external, 'codex-repo'));
  const attachedRepo = createRepo(path.join(external, 'attached-repo'));
  const appRepo = createRepo(path.join(workspaceRoot, 'internal'));
  const projectDataRepo = createRepo(path.join(projectsDir, 'internal'));
  const dataRepo = createRepo(path.join(dataDir, 'other-internal'));
  const ordinary = path.join(external, 'not-a-repo');
  fs.mkdirSync(ordinary);

  const defaultClaudeHome = path.join(root, 'cd');
  const explicitClaudeHome = path.join(root, 'ce');
  const defaultProjects = path.join(defaultClaudeHome, 'projects');
  const explicitProjects = path.join(explicitClaudeHome, 'projects');
  const claudeFolder = path.join(defaultProjects, claudeProjectDirectory(claudeRepo));
  const claudeNullFolder = path.join(defaultProjects, claudeProjectDirectory(claudeNullRepo));
  const mainFolder = path.join(explicitProjects, claudeProjectDirectory(mainNested));
  fs.mkdirSync(claudeFolder, { recursive: true });
  fs.mkdirSync(claudeNullFolder, { recursive: true });
  fs.mkdirSync(mainFolder, { recursive: true });
  const claudeSession = path.join(claudeFolder, 'session.jsonl');
  const mainSession = path.join(mainFolder, 'session.jsonl');
  fs.writeFileSync(claudeSession, 'not opened');
  fs.writeFileSync(mainSession, 'not opened');
  fs.utimesSync(claudeFolder, new Date('2026-01-03T00:00:00Z'), new Date('2026-01-03T00:00:00Z'));
  fs.utimesSync(mainFolder, new Date('2026-01-02T00:00:00Z'), new Date('2026-01-02T00:00:00Z'));
  fs.utimesSync(claudeNullFolder, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
  fs.mkdirSync(path.join(defaultProjects, claudeProjectDirectory(path.join(root, 'gone'))), { recursive: true });
  const ambiguousA = path.join(root, 'amb-a', 'b');
  const ambiguousB = path.join(root, 'amb', 'a-b');
  fs.mkdirSync(ambiguousA, { recursive: true });
  fs.mkdirSync(ambiguousB, { recursive: true });
  fs.mkdirSync(path.join(defaultProjects, claudeProjectDirectory(ambiguousA)), { recursive: true });

  const codexHome = path.join(root, 'codex');
  writeCodex(codexHome, {
    cwd: codexRepo, timestamp: '2026-01-04T00:00:00Z', git: { remote: 'PRIVATE-REMOTE' },
  }, new Date('2026-01-04T00:00:00Z'));
  writeCodex(codexHome, {
    cwd: mainNested, timestamp: '2026-01-02T12:00:00Z',
  }, new Date('2026-01-02T12:00:00Z'));
  const codexDay = path.join(codexHome, 'sessions', '2026', '01', '04');
  fs.writeFileSync(path.join(codexDay, 'rollout-2026-01-04T01-00-00-00000000-0000-0000-0000-000000000001.jsonl'), JSON.stringify({ type: 'event_msg' }));
  fs.writeFileSync(path.join(codexDay, 'rollout-2026-01-04T02-00-00-00000000-0000-0000-0000-000000000002.jsonl'), 'x'.repeat(256 * 1024 + 1));
  writeCodex(codexHome, {
    cwd: path.join(root, 'gone-codex'), timestamp: '2026-01-01T00:00:00Z',
  }, new Date('2026-01-01T00:00:00Z'));
  fs.utimesSync(mainNested, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
  fs.utimesSync(worktreeNested, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));

  const originalOpen = fs.openSync;
  fs.openSync = (file, ...args) => {
    if (String(file).startsWith(defaultProjects) || String(file).startsWith(explicitProjects)) {
      throw new Error('Claude conversation file was opened');
    }
    return originalOpen(file, ...args);
  };
  let result;
  try {
    result = await perms.restrictingAsync(claudeSession, 0o000, 0o600, () => perms.restrictingAsync(mainSession, 0o000, 0o600, async () => {
      const service = createProjectCandidates({
        getWorkspaces: () => [
          { workDir: mainNested }, { workDir: attachedRepo }, { workDir: appRepo },
          { workDir: projectDataRepo }, { workDir: dataRepo }, { workDir: homeDir }, { workDir: ordinary },
          { workDir: path.join(root, 'gone-workspace') },
        ],
        getAgents: () => [
          { runner: 'pi', workDir: worktreeNested },
          { runner: 'claude', workDir: worktreeNested, claudeHome: explicitClaudeHome },
        ],
        projects: { attachedRepos: () => [gitMainRepo(attachedRepo)] },
        homeDir, workspaceRoot, projectsDir, dataDir,
        env: { CLAUDE_CONFIG_DIR: defaultClaudeHome, CODEX_HOME: codexHome },
      });
      return service.discover('yes');
    }));
  } finally {
    fs.openSync = originalOpen;
  }

  assert.equal(result.consent, 'yes');
  assert.equal(result.homeDir, homeDir);
  assert.deepEqual(result.candidates.map(candidate => candidate.repo), [codexRepo, claudeRepo, main, claudeNullRepo]);
  const merged = result.candidates.find(candidate => candidate.repo === main);
  assert.deepEqual(merged.dirs, [fs.realpathSync(mainNested), fs.realpathSync(worktreeNested)].sort());
  assert.deepEqual(merged.sources, ['claude-code', 'codex', 'workspace']);
  assert.equal(merged.lastActiveAt, '2026-01-02T12:00:00.000Z');
  assert.deepEqual(result.candidates.find(candidate => candidate.repo === claudeRepo).sources, ['claude-code']);
  assert.deepEqual(result.candidates.find(candidate => candidate.repo === codexRepo).sources, ['codex']);
  assert.equal(result.candidates.at(-1).lastActiveAt, '2026-01-01T00:00:00.000Z');
  assert.ok(!JSON.stringify(result).includes('PRIVATE-REMOTE'));
  assert.ok(!JSON.stringify(result).includes('SECOND-LINE-MARKER'));
  assert.deepEqual(result.skipped, [
    { source: 'claude-code', reason: 'unreadable', count: 1 },
    { source: 'codex', reason: 'unreadable', count: 1 },
    { source: 'codex', reason: 'too-long', count: 1 },
  ]);
});

test('Codex discovery keeps only the newest configured number of sessions', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-codex-limit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const oldRepo = createRepo(path.join(root, 'old'));
  const newRepo = createRepo(path.join(root, 'new'));
  const codex = path.join(root, 'codex');
  writeCodex(codex, { cwd: oldRepo, timestamp: '2026-01-01T00:00:00Z' }, new Date('2026-01-01T00:00:00Z'));
  writeCodex(codex, { cwd: newRepo, timestamp: '2026-01-02T00:00:00Z' }, new Date('2026-01-02T00:00:00Z'));
  const result = await createProjectCandidates({
    getWorkspaces: () => [], getAgents: () => [], projects: { attachedRepos: () => [] },
    homeDir: path.join(root, 'home'), env: { CODEX_HOME: codex }, codexLimit: 1,
  }).discover('yes');
  assert.deepEqual(result.candidates.map(candidate => candidate.repo), [newRepo]);
});

test('git work is capped at four, whole-request timeout returns partial skips, and missing git is one error', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-project-git-budget-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directories = Array.from({ length: 6 }, (_, index) => {
    const directory = path.join(root, `repo-${index}`);
    fs.mkdirSync(directory);
    return directory;
  });
  let active = 0;
  let peak = 0;
  const result = await createProjectCandidates({
    getWorkspaces: () => directories.map(workDir => ({ workDir })),
    getAgents: () => [], projects: { attachedRepos: () => [] }, homeDir: path.join(root, 'home'),
    resolveRepo: async directory => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active -= 1;
      return directory;
    },
  }).discover('unasked');
  assert.equal(peak, 4);
  assert.equal(result.candidates.length, 6);

  const timed = await createProjectCandidates({
    getWorkspaces: () => directories.map(workDir => ({ workDir })),
    getAgents: () => [], projects: { attachedRepos: () => [] }, homeDir: path.join(root, 'home'),
    requestTimeoutMs: 500,
    resolveRepo: async (_directory, { deadline, now }) => {
      await new Promise(resolve => setTimeout(resolve, 600));
      const error = new Error('timeout');
      error.code = now() >= deadline ? 'git_timeout' : 'invalid_repo';
      throw error;
    },
  }).discover('unasked');
  assert.deepEqual(timed.candidates, []);
  assert.deepEqual(timed.skipped, [{ source: 'git', reason: 'timeout', count: 6 }]);

  const unavailable = await createProjectCandidates({
    getWorkspaces: () => directories.map(workDir => ({ workDir })),
    getAgents: () => [], projects: { attachedRepos: () => [] }, homeDir: path.join(root, 'home'),
    resolveRepo: async () => {
      const error = new Error('missing');
      error.code = 'git_unavailable';
      throw error;
    },
  }).discover('unasked');
  assert.deepEqual(unavailable, {
    consent: 'unasked', homeDir: path.join(root, 'home'), candidates: [],
    skipped: [{ source: 'git', reason: 'no-git', count: 1 }],
  });
});
