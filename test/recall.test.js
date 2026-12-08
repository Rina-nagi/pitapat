const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const { skip: SHELL_SKIP, bash: SHELL_BASH, spawnSyncInShell, shellSync } = require('./agent-shell');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeAgent } = require('../src/config');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const ClaudeRunner = require('../src/lib/runners/claude');
const PiRunner = require('../src/lib/runners/pi');
const perms = require('./permission-fixture');
const {
  ROOT, BIN, COMMAND, SCRIPT,
  fixture, records, run, runCommand, modifiedOn, writeModifiedOn, cleanupAfter,
} = require('./recall-helpers');

cleanupAfter(test);

async function waitFor(file) {
  // 假窗口是「先建出文件、再写内容」两步，写和读在两个进程里、中间没有同步，所以文件在 ≠
  // 结果写完了：读到只写了半截的那一份时再等一轮，只把整份解析得开的当结果。
  const deadline = Date.now() + 5000;
  let lastError = null;
  for (;;) {
    if (fs.existsSync(file)) {
      try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (error) {
        lastError = error;
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for the complete result in ${file}`
        + (lastError ? `; the last read failed: ${lastError.message}` : ''));
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

const EXIT_WAIT_MS = 8000;

async function exited(child, label) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const done = await Promise.race([
    new Promise(resolve => child.once('exit', () => resolve(true))),
    new Promise(resolve => setTimeout(resolve, EXIT_WAIT_MS).unref()),
  ]);
  if (done !== true) {
    throw new Error(`${label} did not exit within ${EXIT_WAIT_MS}ms (pid ${child.pid}); its temp dir is left behind on purpose`);
  }
}

function listedHits(stdout) {
  return stdout.split('\n')
    .map(line => line.match(/^\[\d+\] .*?([^/\\]+) 第 (\d+) 行$/))
    .filter(Boolean)
    .map(([, name, line]) => `${name}:${line}`);
}

test('AgentRuntime prepends recall to the Pi window PATH without replacing it', t => {
  const { root, pi } = fixture(t);
  const configured = new AgentRuntime(normalizeAgent({
    id: 'configured-pi', transport: 'local', runner: 'pi', workDir: root,
    permissions: 'never', localMcp: false,
    pi: {
      command: ['pi'], provider: 'provider', model: 'model', sessionDir: pi,
      extensions: [], args: [], env: { PATH: '/window/tools:/window/bin', OWN: 'kept' },
    },
  }), { dataDir: path.join(root, 'configured-data') });
  const configuredSpawn = configured.buildSpawnArgs();
  assert.equal(configuredSpawn.env.PATH, `${BIN}${path.delimiter}/window/tools:/window/bin`);
  assert.equal(configuredSpawn.env.OWN, 'kept');
  configured.destroy();

  const inherited = new AgentRuntime(normalizeAgent({
    id: 'inherited-pi', transport: 'local', runner: 'pi', workDir: root,
    permissions: 'never', localMcp: false,
    pi: {
      command: ['pi'], provider: 'provider', model: 'model', sessionDir: pi,
      extensions: [], args: [], env: {},
    },
  }), { dataDir: path.join(root, 'inherited-data') });
  assert.equal(
    inherited.buildSpawnArgs().env.PATH,
    `${BIN}${path.delimiter}${process.env.PATH || ''}`,
  );
  inherited.destroy();
});

test('isolated Pi window processes execute recall from their inherited PATH', t => isolatedWindowRecall(t, 'Pi'));

test('explicit directory scope reports a file it cannot open and still searches the rest', t => {
  if (process.platform === 'win32') return t.skip('这条的夹具（test/permission-fixture.js → WindowsAclFixture 的 icacls /deny RD）在这台上设了拒绝之后那份文件照样读得到（实测搜到 2 处、没有「没有读取权限」），造不出读不了的文件；让文件真读不了的夹具归 W1/W12');
  const { root, pi } = fixture(t);
  const scope = path.join(root, 'with-locked');
  fs.mkdirSync(scope);
  const locked = path.join(scope, 'locked.txt');
  writeModifiedOn(locked, 'BESIDE-THE-LOCKED-FILE\n', 2);
  perms.restricting(locked, 0o000, 0o644, () => {
    writeModifiedOn(path.join(scope, 'open.txt'), 'BESIDE-THE-LOCKED-FILE\n', 1);

    const result = run(['BESIDE-THE-LOCKED-FILE', scope], records(pi));
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /共 1 处命中/);
    assert.match(result.stdout, new RegExp(locked.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(result.stdout, /没有读取权限/);
    assert.doesNotMatch(result.stdout, /EACCES/);
  });
});

test('Pi and Claude runners preserve existing environment while adding recall environment', () => {
  const recall = { PATH: '/recall/bin:/old/bin', MOUSECREW_RECALL_RECORDS: '[scope]' };
  const pi = new PiRunner({
    id: 'pi', runner: 'pi', workDir: os.tmpdir(), permissions: 'never', localMcp: false,
    compactKind: 'work',
    pi: {
      command: ['pi'], provider: 'provider', model: 'model', sessionDir: '/sessions',
      extensions: [], args: [], env: { ELECTRON_RUN_AS_NODE: '1', OWN: 'kept' },
    },
  }, {
    createMcpConfig: () => ({ pi: () => ({ path: '/tmp/mcp.json', serverNames: [] }) }),
  });
  assert.deepEqual(pi.buildSpawnArgs(null, null, null, recall).env, {
    ELECTRON_RUN_AS_NODE: '1', OWN: 'kept', PI_MCP_CONFIG_MODE: 'exclusive', ...recall,
  });

  const claude = new ClaudeRunner({
    id: 'claude', runner: 'claude', workDir: os.tmpdir(), permissions: 'never',
    compactKind: 'work', localMcp: false, claudeHome: '/private/claude', claudeHomeExplicit: true,
  });
  assert.deepEqual(claude.buildSpawnArgs(null, null, null, recall).env, {
    CLAUDE_CONFIG_DIR: '/private/claude', ...recall,
  });
});

test('AgentRuntime owns the window scope, PATH entry, and predeclared Claude session id', t => {
  const { root, pi, claude } = fixture(t);
  const data = path.join(root, 'data');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'session_mouse.json'), JSON.stringify({
    sessionId: null,
    sessions: [
      {
        localSessionId: 'local-pi', sessionId: 'pi-old', runner: 'pi', title: null,
        startedAt: '2026-01-01T00:00:00.000Z', lastActiveAt: '2026-01-01T00:00:01.000Z',
      },
      {
        localSessionId: 'local-claude', sessionId: 'claude-old', runner: 'claude', title: null,
        startedAt: '2026-01-02T00:00:00.000Z', lastActiveAt: '2026-01-02T00:00:01.000Z',
      },
    ],
  }));
  const cfg = normalizeAgent({
    id: 'mouse', workspace: 'desk', transport: 'local', runner: 'claude', workDir: root,
    claudeHome: path.dirname(claude), localMcp: false,
  });
  const rt = new AgentRuntime(cfg, { dataDir: data });
  const spawn = rt.buildSpawnArgs();
  const predicted = spawn.args[spawn.args.indexOf('--session-id') + 1];
  assert.match(predicted, /^[0-9a-f-]{36}$/);
  const scope = JSON.parse(spawn.env.MOUSECREW_RECALL_RECORDS);
  const piDirectory = path.join(root, '.mousecrew', 'sessions', 'mouse');
  const claudeDirectory = path.join(path.dirname(claude), 'projects', path.resolve(root).replace(/[^A-Za-z0-9]/g, '-'));
  assert.deepEqual(scope.map(item => item.directory).sort(), [piDirectory, claudeDirectory].sort());
  const piScope = scope.find(item => item.directory === piDirectory);
  const claudeScope = scope.find(item => item.directory === claudeDirectory);
  assert.deepEqual(claudeScope.files.map(item => item.name), [
    `${predicted}.jsonl`, 'claude-old.jsonl',
  ]);
  assert.equal(spawn.env.MOUSECREW_RECALL_RUNTIME, process.execPath);
  assert.equal(spawn.env.MOUSECREW_RECALL_SCRIPT, SCRIPT);
  assert.equal(spawn.env.MOUSECREW_RECALL_ARCHIVE, undefined);
  assert.equal(spawn.env.MOUSECREW_RECALL_WINDOW, undefined);
  assert.equal(spawn.env.PATH.split(path.delimiter)[0], BIN);
  assert.ok(piScope.files === undefined, 'Pi scope is the whole per-window directory');
  assert.ok(!claudeScope.files.some(item => item.name === 'other.jsonl'));
  rt.destroy();
});

test('会话账里留着另一个号的会话：召回范围仍只算当前号的目录，读不到那个号的文件', t => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const { root } = fixture(t);
  const ownHome = path.join(root, 'own-account');
  const otherHome = path.join(root, 'another-account');
  const project = path.resolve(root).replace(/[^A-Za-z0-9]/g, '-');
  const foreign = path.join(otherHome, 'projects', project, 'from-the-other-account.jsonl');
  fs.mkdirSync(path.dirname(foreign), { recursive: true });
  fs.writeFileSync(foreign, 'ONLY-THE-OTHER-ACCOUNT-HAS-THIS\n');
  const own = path.join(ownHome, 'projects', project);
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, 'own.jsonl'), 'ordinary words of this account\n');
  const data = path.join(root, 'data');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'session_mouse.json'), JSON.stringify({
    sessionId: null,
    sessions: [
      { localSessionId: 'local-own', sessionId: 'own', runner: 'claude', title: null,
        startedAt: '2026-01-01T00:00:00.000Z', lastActiveAt: '2026-01-01T00:00:01.000Z' },
      { localSessionId: 'local-other', sessionId: 'from-the-other-account', runner: 'claude', title: null,
        startedAt: '2026-01-02T00:00:00.000Z', lastActiveAt: '2026-01-02T00:00:01.000Z' },
    ],
  }));
  const cfg = normalizeAgent({ id: 'mouse', transport: 'local', runner: 'claude', workDir: root,
    claudeHome: ownHome, localMcp: false });
  const rt = new AgentRuntime(cfg, { dataDir: data });
  const scope = JSON.parse(rt.buildSpawnArgs().env.MOUSECREW_RECALL_RECORDS);
  rt.destroy();
  assert.deepEqual(scope.map(item => item.directory), [own]);
  assert.ok(!JSON.stringify(scope).includes(otherHome), '范围里不该出现另一个号的目录');
  assert.equal(fs.existsSync(path.join(scope[0].directory, 'from-the-other-account.jsonl')), false,
    '那个号的会话在范围里指到的是本号目录下一份不存在的记录');
  const result = run(['--record', 'ONLY-THE-OTHER-ACCOUNT-HAS-THIS'], JSON.stringify(scope));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /没有命中「ONLY-THE-OTHER-ACCOUNT-HAS-THIS」/);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(otherHome));
});

test('the command runs from PATH with Electron acting as Node', t => {
  if (process.platform === 'win32') return t.skip('夹具钉的是 Mac 的 Electron 路径（desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron），Windows 上是 electron.exe，另找它归 W7e');
  if (process.platform === 'linux') return t.skip('Linux desktop is out of scope: the desktop dependencies carry no Electron binary, so there is no Electron to act as Node');
  const { pi } = fixture(t);
  fs.writeFileSync(path.join(pi, 'electron.jsonl'), 'ELECTRON-RECALL-PROOF\n');
  const electron = path.join(
    ROOT, 'desktop', 'node_modules', 'electron', 'dist',
    'Electron.app', 'Contents', 'MacOS', 'Electron',
  );
  assert.ok(fs.existsSync(electron), `missing Electron test runtime: ${electron}`);
  const result = run(['--record', 'ELECTRON-RECALL-PROOF'], records(pi), electron);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /共 1 处命中/);
});

test('isolated Claude window processes execute recall from their inherited PATH', t => isolatedWindowRecall(t, 'Claude'));

test('explicit scope bounds an all-unread error and reports omitted paths', t => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const { root, pi } = fixture(t);
  const missing = Array.from(
    { length: 100 },
    (_, index) => path.join(root, `${String(index).padStart(3, '0')}-${'missing'.repeat(14)}.txt`),
  );

  const result = run(['UNREAD-BOUND-PROOF', ...missing], records(pi));
  assert.notEqual(result.status, 0);
  assert.ok(Array.from(result.stdout + result.stderr).length <= 6000);
  assert.match(result.stderr, /没有可读的文件或目录/);
  assert.match(result.stderr, new RegExp(missing[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(result.stderr, /还有 \d+ 个没读成/);
});

test('recall scopes Claude files explicitly and reports no match without widening', t => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const { claude } = fixture(t);
  fs.writeFileSync(path.join(claude, 'mine.jsonl'), 'mine has ordinary words\n');
  fs.writeFileSync(path.join(claude, 'other.jsonl'), 'PRIVATE-OTHER-WINDOW\n');
  const source = JSON.stringify([{
    directory: claude,
    files: [{ name: 'mine.jsonl', activeAt: '2026-01-02T00:00:00.000Z' }],
  }]);

  const result = run(['--record', 'PRIVATE-OTHER-WINDOW'], source);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '没有命中「PRIVATE-OTHER-WINDOW」。搜了这一窗的 1 份记录。');
});

test('several explicit scopes merge by age and count a repeated file once', t => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const { root, pi } = fixture(t);
  const first = path.join(root, 'first');
  const second = path.join(root, 'second');
  fs.mkdirSync(first);
  fs.mkdirSync(second);
  const repeated = path.join(first, 'oldest.txt');
  writeModifiedOn(repeated, 'MERGED-SCOPE-PROOF\n', 1);
  writeModifiedOn(path.join(first, 'middle.txt'), 'MERGED-SCOPE-PROOF\n', 2);
  writeModifiedOn(path.join(second, 'newest.txt'), 'MERGED-SCOPE-PROOF\n', 3);

  const result = run(['MERGED-SCOPE-PROOF', first, second, repeated], records(pi));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /共 3 处命中/);
  assert.deepEqual(listedHits(result.stdout), ['newest.txt:1', 'middle.txt:1', 'oldest.txt:1']);
});

test('explicit scope over the byte limit keeps the newer file behind an older huge one', t => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const { root, pi } = fixture(t);
  const scope = path.join(root, 'too-big-by-age');
  fs.mkdirSync(scope);
  const huge = path.join(scope, 'a-huge.txt');
  const handle = fs.openSync(huge, 'w');
  fs.writeSync(handle, Buffer.alloc(8192, 'a'));
  fs.ftruncateSync(handle, (500 * 1024 * 1024) + 1);
  fs.closeSync(handle);
  modifiedOn(huge, 1);
  writeModifiedOn(path.join(scope, 'z-small.txt'), 'BEHIND-THE-HUGE-FILE\n', 2);

  const result = run(['BEHIND-THE-HUGE-FILE', scope], records(pi));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /共 1 处命中/);
  assert.match(result.stdout, /只搜了最新的 1 份/);
});

test('explicit directory scope recurses while skipping excluded, binary, and linked files', t => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const { root, pi } = fixture(t);
  const scope = path.join(root, 'scope');
  fs.mkdirSync(path.join(scope, 'nested'), { recursive: true });
  fs.mkdirSync(path.join(scope, '.git'));
  fs.mkdirSync(path.join(scope, 'node_modules'));
  fs.writeFileSync(path.join(scope, 'one.txt'), 'DIRECTORY-SCOPE-PROOF one\n');
  fs.writeFileSync(path.join(scope, 'nested', 'two.md'), 'DIRECTORY-SCOPE-PROOF two\n');
  fs.writeFileSync(path.join(scope, '.git', 'hidden'), 'DIRECTORY-SCOPE-PROOF git\n');
  fs.writeFileSync(path.join(scope, 'node_modules', 'hidden'), 'DIRECTORY-SCOPE-PROOF module\n');
  fs.writeFileSync(path.join(scope, 'binary.dat'), 'DIRECTORY-SCOPE-PROOF\0binary\n');
  const outside = path.join(root, 'outside.txt');
  fs.writeFileSync(outside, 'DIRECTORY-SCOPE-PROOF linked\n');
  fs.symlinkSync(outside, path.join(scope, 'linked.txt'));

  const result = run(['DIRECTORY-SCOPE-PROOF', scope], records(pi));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /共 2 处命中/);
  assert.match(result.stdout, /one\.txt/);
  assert.match(result.stdout, /two\.md/);
  assert.doesNotMatch(result.stdout.replaceAll(root, ''), /git|module|binary|linked/);
});

test('explicit scope stops before a text file would cross the byte limit', t => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const { root, pi } = fixture(t);
  const oversized = path.join(root, 'oversized.txt');
  const handle = fs.openSync(oversized, 'w');
  fs.writeSync(handle, Buffer.alloc(8192, 'a'));
  fs.ftruncateSync(handle, (500 * 1024 * 1024) + 1);
  fs.closeSync(handle);

  const result = run(['BYTE-LIMIT-PROOF', oversized], records(pi));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /只搜了最新的 0 份/);
  assert.match(result.stdout, /范围太大.*缩小/);
});

test('explicit scope lists the newest file first and keeps line order inside a file', t => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const { root, pi } = fixture(t);
  const scope = path.join(root, 'newest-first');
  fs.mkdirSync(scope);
  writeModifiedOn(path.join(scope, 'a-oldest.md'), 'NEWEST-FIRST-PROOF\n', 1);
  writeModifiedOn(path.join(scope, 'm-middle.md'), 'NEWEST-FIRST-PROOF\n', 2);
  writeModifiedOn(path.join(scope, 'z-newest.md'), 'NEWEST-FIRST-PROOF\nother\nNEWEST-FIRST-PROOF\n', 3);

  const result = run(['NEWEST-FIRST-PROOF', scope], records(pi));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(listedHits(result.stdout), ['z-newest.md:1', 'z-newest.md:3', 'm-middle.md:1', 'a-oldest.md:1']);
});

test('explicit file scope excludes the window records and reports the file path and line', t => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const { root, pi } = fixture(t);
  const selected = path.join(root, 'selected.txt');
  fs.writeFileSync(selected, 'first\nFILE-SCOPE-PROOF\n');
  fs.writeFileSync(path.join(pi, 'window.jsonl'), 'FILE-SCOPE-PROOF must stay out\n');

  // The hit header clips paths longer than 120 characters; the per-hit open command
  // always carries the path verbatim, so the path check reads it from there and the
  // line number check from the header — neither depends on how long tmpdir spells.
  const result = run(['FILE-SCOPE-PROOF', selected], records(pi));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /共 1 处命中/);
  assert.match(result.stdout, /\[1\] [^\n]+ 第 2 行/);
  assert.ok(result.stdout.includes(selected), `open command must carry the full path:\n${result.stdout}`);
  assert.doesNotMatch(result.stdout, /window\.jsonl/);

  // A ≥121-char path exercises the clipped header branch; the checks above must still hold.
  const deepDirectory = path.join(
    root, 'deep', 'd'.repeat(Math.max(1, 125 - root.length - '/deep/'.length - '/selected.txt'.length)),
  );
  fs.mkdirSync(deepDirectory, { recursive: true });
  const deepSelected = path.join(deepDirectory, 'selected.txt');
  assert.ok(deepSelected.length >= 121, `deep path must stay ≥121 chars: ${deepSelected}`);
  fs.writeFileSync(deepSelected, 'first\nFILE-SCOPE-PROOF\n');
  const deepResult = run(['FILE-SCOPE-PROOF', deepSelected], records(pi));
  assert.equal(deepResult.status, 0, deepResult.stderr);
  assert.match(deepResult.stdout, /共 1 处命中/);
  assert.match(deepResult.stdout, /\[1\] …[^\n]*[\\/]selected\.txt 第 2 行/);
  assert.ok(deepResult.stdout.includes(deepSelected),
    `open command must carry the full path:\n${deepResult.stdout}`);
  assert.doesNotMatch(deepResult.stdout, /window\.jsonl/);
});

test('explicit scope lists unread paths, keeps readable results, and fails if none are readable', t => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const { root, pi } = fixture(t);
  const readable = path.join(root, 'readable.txt');
  const missing = path.join(root, 'missing.txt');
  const alsoMissing = path.join(root, 'also-missing.txt');
  fs.writeFileSync(readable, 'PARTIAL-SCOPE-PROOF\n');

  const partial = run(['PARTIAL-SCOPE-PROOF', missing, readable], records(pi));
  assert.equal(partial.status, 0, partial.stderr);
  assert.match(partial.stdout, /共 1 处命中/);
  assert.match(partial.stdout, new RegExp(missing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(partial.stdout, /不存在/);

  const none = run(['PARTIAL-SCOPE-PROOF', missing, alsoMissing], records(pi));
  assert.notEqual(none.status, 0);
  assert.match(none.stderr, /没有可读的文件或目录/);
  assert.match(none.stderr, new RegExp(missing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(none.stderr, new RegExp(alsoMissing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('recall has clear nonzero errors for missing input, environment, and directories', t => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const { root } = fixture(t);
  const noTerm = run([], records(root));
  assert.notEqual(noTerm.status, 0);
  assert.match(noTerm.stderr, /没有给要找的词/);

  const noEnvironment = spawnSyncInShell(COMMAND, ['word'], {
    encoding: 'utf8', env: { PATH: process.env.PATH || '' },
  });
  assert.notEqual(noEnvironment.status, 0);
  assert.match(noEnvironment.stderr, /不在 mousecrew 窗口环境里/);

  const missing = run(['--record', 'word'], records(path.join(root, 'gone')));
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /记录目录不存在/);
});

test('many explicit hits keep complete hit blocks and executable open commands within budget', t => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const { root, pi } = fixture(t);
  const files = Array.from({ length: 50 }, (_, index) => (
    path.join(root, `${String(index).padStart(2, '0')}-${'record'.repeat(15)}.txt`)
  ));
  for (const [index, file] of files.entries()) {
    writeModifiedOn(file, `OUTPUT-BOUND-PROOF FILE-${String(index).padStart(2, '0')}\n`, 50 - index);
  }

  const search = run(['OUTPUT-BOUND-PROOF', ...files], records(pi));
  assert.equal(search.status, 0, search.stderr);
  assert.ok(Array.from(search.stdout + search.stderr).length <= 6000);
  assert.match(search.stdout, /\[1\][\s\S]*OUTPUT-BOUND-PROOF/);
  assert.match(search.stdout, /还有 \d+ 处没列/);
  const commands = [...search.stdout.matchAll(/`(mousecrew-recall --open 1[^`]+)`/g)];
  assert.ok(commands.length > 1);
  assert.equal((search.stdout.match(/`/g) || []).length % 2, 0);

  const opened = runCommand(commands[1][1], records(pi));
  assert.equal(opened.status, 0, opened.stderr);
  assert.match(opened.stdout, /第 1 处[\s\S]*OUTPUT-BOUND-PROOF FILE-01/);
  assert.doesNotMatch(opened.stdout, /FILE-00/);
});

test('recall orders newer records first, opens the selected hit, and gives paging commands', t => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const { pi } = fixture(t);
  const old = path.join(pi, 'old.jsonl');
  const fresh = path.join(pi, 'fresh.jsonl');
  fs.writeFileSync(old, `old TOKEN ${'x'.repeat(12_000)}\n`);
  fs.writeFileSync(fresh, `fresh TOKEN\nsecond TOKEN ${'y'.repeat(12_000)}\n`);
  fs.utimesSync(old, new Date('2026-01-01'), new Date('2026-01-01'));
  fs.utimesSync(fresh, new Date('2026-01-02'), new Date('2026-01-02'));

  const search = run(['--record', 'token'], records(pi));
  assert.equal(search.status, 0, search.stderr);
  assert.ok(search.stdout.indexOf('fresh.jsonl') < search.stdout.indexOf('old.jsonl'));
  assert.match(search.stdout, /mousecrew-recall --record --open <编号> token/);

  const opened = run(['--record', '--open', '2', 'token'], records(pi));
  assert.equal(opened.status, 0, opened.stderr);
  assert.match(opened.stdout, /第 2 处[\s\S]*second TOKEN/);
  assert.match(opened.stdout, /继续往后看：`mousecrew-recall --record --open 2 --page 1 token`/);
  assert.ok(Array.from(opened.stdout).length <= 6000);

  const invalid = run(['--record', '--open', '9', 'token'], records(pi));
  assert.equal(invalid.status, 0, invalid.stderr);
  assert.match(invalid.stdout, /只有 3 处命中，没有第 9 处/);
});

test('explicit hits carry a single-file open command whose local index opens the same hit', t => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const { root, pi } = fixture(t);
  const selected = path.join(root, 'selected record.txt');
  const empty = path.join(root, 'empty record.txt');
  fs.writeFileSync(selected, `first COPY-OPEN-PROOF\nsecond COPY-OPEN-PROOF ${'x'.repeat(12_000)}\n`);
  fs.writeFileSync(empty, 'nothing here\n');

  const search = run(['COPY-OPEN-PROOF', selected, empty], records(pi));
  assert.equal(search.status, 0, search.stderr);
  const openCommand = search.stdout.match(/`(mousecrew-recall --open 2[^`]+)`/)[1];
  assert.match(openCommand, /'[^']*selected record\.txt'/);
  assert.doesNotMatch(openCommand, /empty record\.txt/);
  const opened = runCommand(openCommand, records(pi));
  assert.equal(opened.status, 0, opened.stderr);
  assert.match(opened.stdout, /第 2 处[\s\S]*second COPY-OPEN-PROOF/);
  const pageCommand = opened.stdout.match(/`(mousecrew-recall --open 2 --page 1[^`]+)`/)[1];
  const paged = runCommand(pageCommand, records(pi));
  assert.equal(paged.status, 0, paged.stderr);
  assert.match(paged.stdout, /第 2 处[\s\S]*第 1 段/);
});

test('recall defaults to the workspace backend, filters --mine, and never prints JSON', async t => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const { root, pi } = fixture(t);
  const archive = path.join(root, 'desk.jsonl');
  fs.writeFileSync(archive, [
    {
      messageId: 1, at: '2026-10-16T01:00:00.000Z', speaker: '她', windowId: 'mine',
      source: 'App', content: '第一句 海棠\n「引号」😀',
    },
    {
      messageId: 2, at: '2026-10-16T01:01:00.000Z', speaker: '别的鼠', windowId: 'other',
      source: 'App', content: `别窗 海棠 ${'长'.repeat(9000)}`,
    },
  ].map(value => JSON.stringify(value)).join('\n') + '\n');
  const { build } = require('../src/server');
  const http = require('node:http');
  const { spawn } = require('node:child_process');
  const { createFakeWindowsPrivateFiles } = require('./fake-windows-private-files');
  const tokenFile = path.join(root, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'recall-fixture-token' }), { mode: 0o600 });
  const ctx = build({ config: { dbPath: path.join(root, 'store.db'), tokenFile,
    archivePath: path.join(root, 'group.jsonl'), projectsDir: path.join(root, 'projects'),
    projectDiscoveryFile: path.join(root, 'project-discovery.json'),
    notify: { type: 'none' }, delivery: {}, nudge: { enabled: false }, contextWatch: { enabled: false } },
  agents: ['mine', 'other'].map(id => normalizeAgent({ id, displayName: id === 'mine' ? '本窗' : '别的鼠',
    workspace: 'desk', transport: 'local', runner: 'claude', workDir: root, localMcp: false })) },
  process.platform === 'win32' ? { privateFiles: createFakeWindowsPrivateFiles().files } : {});
  const server = http.createServer(ctx.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    ctx.login.destroy(); ctx.projectDocuments.detach(); ctx.hub.detach(); ctx.dispatcher.detach();
    ctx.meetings.detach(); ctx.threadWatcher.stop(); ctx.lifetick.stop(); ctx.watchdogFollowup.stop();
    ctx.manager.destroyAll(); ctx.logbook.close(); await ctx.store.close(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const messageIds = [];
  for (const entry of JSON.parse(`[${fs.readFileSync(archive, 'utf8').trim().split('\n').join(',')}]`)) {
    const role = entry.speaker === '她' ? 'user' : 'assistant';
    const metadata = JSON.stringify({ caller: 'dm' });
    const inserted = ctx.store.msg.insert.run(`dm-${entry.windowId}`, role, entry.content, entry.at, metadata);
    messageIds.push(Number(inserted.lastInsertRowid));
    ctx.conversationArchive.record({ id: messageIds.at(-1) }, ctx.manager.get(entry.windowId));
  }
  assert.equal(ctx.conversationArchive.backfill({ created: 'isolated-fixture' }).ready, true);
  const env = { ...process.env, MOUSECREW_URL: `http://127.0.0.1:${server.address().port}`,
    MOUSECREW_TOKEN: ctx.scopedTokens.create('mine'), MOUSECREW_RECALL_ARCHIVE: archive };
  const runRecall = args => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; }); child.stderr.on('data', data => { stderr += data; });
    child.once('error', reject); child.once('close', status => resolve({ status, stdout, stderr }));
  });
  const all = await runRecall(['海棠']);
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /「海棠」这一页 2 条命中，从新到旧/);
  assert.match(all.stdout, /2026-10-16T01:00:00\.000Z · 她 · 第一句 海棠/);
  assert.match(all.stdout, /2026-10-16T01:01:00\.000Z · 别的鼠 · 别窗 海棠/);
  assert.doesNotMatch(all.stdout, /messageId|windowId|"content"/);

  const mine = await runRecall(['--mine', '海棠']);
  assert.equal(mine.status, 0, mine.stderr);
  assert.match(mine.stdout, /「海棠」这一页 1 条命中/);
  assert.match(mine.stdout, /她 · 第一句 海棠/);
  assert.doesNotMatch(mine.stdout, /别的鼠/);
  assert.match(mine.stdout, /mousecrew-recall --mine --open <编号> 海棠/);

  const otherId = messageIds[1];
  const opened = await runRecall(['--open', String(otherId), '海棠']);
  assert.equal(opened.status, 0, opened.stderr);
  assert.match(opened.stdout, new RegExp(`第 ${otherId} 条 · 2026-10-16T01:01:00\\.000Z · 别的鼠`));
  assert.match(opened.stdout, new RegExp(`mousecrew-recall --open ${otherId} --page 1 海棠`));
  assert.ok(Array.from(opened.stdout).length <= 6000);

  ctx.store.db.exec('DELETE FROM conversation_message_origins; DELETE FROM messages');
  const empty = await runRecall(['词']);
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(empty.stdout.trim(), '这个工作区的 archive 还是空的');
  delete env.MOUSECREW_URL;
  const unavailable = await runRecall(['海棠']);
  assert.equal(unavailable.status, 2);
  assert.match(unavailable.stderr, /拿不到本机后台/);
  assert.equal(unavailable.stdout, '');
});

test('recall searches literal case-insensitive text, Chinese, long lines, and stays bounded', t => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const { pi } = fixture(t);
  const marker = 'HAITANG-7391';
  const huge = `${'a'.repeat(700_000)}${marker}${'b'.repeat(700_000)}${marker.toLowerCase()}${'c'.repeat(700_000)}${marker}`;
  const long = `${'d'.repeat(60_000)}LONG-MARK${'e'.repeat(60_000)}`;
  fs.writeFileSync(path.join(pi, 'large.jsonl'), `${huge}\n${long}\n短行 literal.* [x]\n中文海棠词在这里\n`);

  const large = run(['--record', marker], records(pi));
  assert.equal(large.status, 0, large.stderr);
  assert.match(large.stdout, /共 3 处命中/);
  assert.match(large.stdout, /\[1\][\s\S]*\[2\][\s\S]*\[3\]/);
  assert.ok(Array.from(large.stdout).length <= 6000);

  for (const term of ['LONG-MARK', 'literal.*', '海棠词']) {
    const result = run(['--record', term], records(pi));
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /共 1 处命中/);
    assert.ok(Array.from(result.stdout).length <= 6000);
  }

  fs.writeFileSync(
    path.join(pi, 'many.jsonl'),
    Array.from({ length: 12 }, (_, index) => `row ${index} MANY-HITS`).join('\n'),
  );
  const many = run(['--record', 'many-hits'], records(pi));
  assert.equal(many.status, 0, many.stderr);
  assert.match(many.stdout, /共 12 处命中/);
  assert.match(many.stdout, /还有 4 处没列/);
  assert.equal((many.stdout.match(/^\[\d+\]/gm) || []).length, 8);
});

async function isolatedWindowRecall(t, runner) {
  if (runner === 'Claude' && process.platform === 'win32') {
    return t.skip('Windows fake-window recall has no result within 30s (cause unresolved, tracked under 上线以后的那张网 #32); the Claude window inherited PATH is covered by test/claude-window-windows.test.js');
  }
  if (runner === 'Pi' && process.platform === 'win32') {
    return t.skip('Windows fake-window recall has no result within 30s (cause unresolved); real App Pi bash recall and inherited PATH are covered by the HTTP scenario');
  }
  const { root, pi } = fixture(t);
  const fake = path.join(root, 'fake-runner.js');
  const piProof = path.join(root, 'pi-proof.json');
  const claudeProof = path.join(root, 'claude-proof.json');
  fs.writeFileSync(fake, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
if (process.argv.includes('auth') && process.argv.includes('check')) {
  process.stdout.write(JSON.stringify({ status: 'ready', authType: 'subscription' }));
  process.exit(0);
}
const claude = process.argv.includes('--session-id');
const term = claude ? 'CLAUDE-ISOLATED-PROOF' : 'PI-ISOLATED-PROOF';
const output = ${JSON.stringify(claudeProof)};
if (claude) {
  const scope = JSON.parse(process.env.MOUSECREW_RECALL_RECORDS);
  const source = scope.find(item => Array.isArray(item.files));
  fs.mkdirSync(source.directory, { recursive: true });
  fs.writeFileSync(path.join(source.directory, source.files[0].name), term + '\\n');
}
const shell = require(${JSON.stringify(path.join(__dirname, 'agent-shell'))});
const result = shell.spawnSyncInShell('mousecrew-recall', ['--record', term], { encoding: 'utf8', env: process.env });
fs.writeFileSync(claude ? output : ${JSON.stringify(piProof)}, JSON.stringify({
  status: result.status, stdout: result.stdout, stderr: result.stderr,
  error: result.error && result.error.message,
}));
process.stdin.resume();
`);
  fs.chmodSync(fake, 0o755);
  fs.writeFileSync(path.join(pi, 'pi-session.jsonl'), 'PI-ISOLATED-PROOF\n');

  if (runner === 'Pi') {
  const piRuntime = new AgentRuntime(normalizeAgent({
    id: 'pi-window', transport: 'local', runner: 'pi', workDir: root,
    permissions: 'never', localMcp: false,
    pi: {
      command: [process.execPath, fake], provider: 'provider', model: 'model',
      sessionDir: pi, extensions: [], args: [],
    },
  }), { dataDir: path.join(root, 'pi-data') });
  piRuntime.start();
  const piChild = piRuntime.proc;
  t.after(async () => {
    piRuntime.destroy();
    await exited(piChild, 'pi window runtime');
  });
  const piResult = await waitFor(piProof);
  assert.equal(piResult.status, 0, piResult.error || piResult.stderr);
  assert.match(piResult.stdout, /PI-ISOLATED-PROOF/);
  t.diagnostic(`Pi fake window: ${JSON.stringify(piResult)}`);
  } else {
  const claudeRuntime = new AgentRuntime(normalizeAgent({
    id: 'claude-window', transport: 'local', runner: 'claude', workDir: root,
    permissions: 'never', localMcp: false, cliCommand: fake,
    claudeHome: path.join(root, 'claude-home'),
  }), { dataDir: path.join(root, 'claude-data') });
  claudeRuntime.start();
  const claudeChild = claudeRuntime.proc;
  t.after(async () => {
    claudeRuntime.destroy();
    await exited(claudeChild, 'claude window runtime');
  });
  const claudeResult = await waitFor(claudeProof);
  assert.equal(claudeResult.status, 0, claudeResult.error || claudeResult.stderr);
  assert.match(claudeResult.stdout, /CLAUDE-ISOLATED-PROOF/);
  t.diagnostic(`Claude fake window: ${JSON.stringify(claudeResult)}`);
  }
}

