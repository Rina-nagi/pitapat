const { CREW, PROJECTS, assert, boot, createProjectCandidates, execFileSync, fs, git, http, newOrder, normalizeAgent, os, path, start, test } = require('./routes-helpers.cjs');

const { shellQuote } = require('./shell-quote');

// mock.timers 只换全局 setTimeout/clearTimeout，先留住真的，免得期限自己也被冻住
const realTimer = { setTimeout, clearTimeout };


test('slow asynchronous git discovery does not queue the health route', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-project-health-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main']);
  const raw = { id: 'slow', transport: 'terminal', terminal: { adapter: 'none' }, workDir: repo };
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  // 整批共用一个假 HOME：别台的测试会往共享的 CLAUDE_CONFIG_DIR/projects 落
  // 自己临时目录的项目文件夹，claude-code/codex 源会把它们捞进这条 discover，
  // 慢 git 下多出一笔超时。先指两个空目录再 boot——normalizeAgent 在 boot 时就把
  // agent 的 claudeHome 从 env 拷走，产品服务则在 discover 时才读 env，两处都要抢在前面。
  const emptyClaudeHome = path.join(root, 'empty-claude');
  const emptyCodexHome = path.join(root, 'empty-codex');
  fs.mkdirSync(emptyClaudeHome);
  fs.mkdirSync(emptyCodexHome);
  const originalPath = process.env.PATH;
  const originalNodeOptions = process.env.NODE_OPTIONS;
  const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  const originalCodexHome = process.env.CODEX_HOME;
  process.env.CLAUDE_CONFIG_DIR = emptyClaudeHome;
  process.env.CODEX_HOME = emptyCodexHome;
  try {
    const { call } = await boot(t, [normalizeAgent(raw)], {}, [raw]);
    if (process.platform === 'win32') {
      // execFile 只起真程序（.exe/.com，不起脚本），所以慢 git 是 node.exe 本身 + 一个卡住的 preload
      // （同 test/git-main-repo.test.js:54-63）。这条测的是「发现超时」，不需要真的静 git。
      const slow = path.join(bin, 'slow-git.js');
      fs.writeFileSync(slow, 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);\n');
      try { fs.linkSync(process.execPath, path.join(bin, 'git.exe')); } catch { fs.copyFileSync(process.execPath, path.join(bin, 'git.exe')); }
      // NODE_OPTIONS 解析会吃掉引号里的反斜杠，交给 node 一个正斜杠路径。
      process.env.NODE_OPTIONS = `${originalNodeOptions ? `${originalNodeOptions} ` : ''}--require "${slow.replaceAll('\\', '/')}"`;
    } else {
      const realGit = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim();
      fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\n/bin/sleep 6\nexec ${shellQuote(realGit)} "$@"\n`);
      fs.chmodSync(path.join(bin, 'git'), 0o755);
    }
    process.env.PATH = `${bin}${path.delimiter}${originalPath}`;
    assert.equal((await call('PUT', '/api/projects/discovery-consent', { allow: true })).status, 200);
    const candidates = call('GET', '/api/projects/candidates');
    await new Promise(resolve => setTimeout(resolve, 50));
    let discoverySettled = false;
    candidates.then(() => { discoverySettled = true; }, () => { discoverySettled = true; });
    // 不排队：健康检查答完时，6 秒的 git 发现还没完（预算只防真排队时挂死，不拿墙钟卡）
    const health = await Promise.race([
      call('GET', '/healthz'),
      new Promise((resolve, reject) => setTimeout(
        () => reject(new Error('healthz queued behind the slow git discovery')), 10_000,
      )),
    ]);
    assert.equal(health.status, 200);
    assert.equal(discoverySettled, false, '健康检查答完时 git 发现还没完（没排在它后面）');
    const discovered = await candidates;
    assert.equal(discovered.status, 200);
    assert.deepEqual(discovered.body.candidates, []);
    assert.deepEqual(discovered.body.skipped, [{ source: 'git', reason: 'timeout', count: 1 }]);
  } finally {
    process.env.PATH = originalPath;
    if (originalNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = originalNodeOptions;
    if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
  }
});

test('slow Claude directory reads honor the total discovery deadline without queuing health', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-project-claude-slow-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const claudeProjects = path.join(root, 'claude', 'projects');
  fs.mkdirSync(claudeProjects, { recursive: true });
  const realClaudeProjects = fs.realpathSync(claudeProjects);
  const service = createProjectCandidates({
    getWorkspaces: () => [], getAgents: () => [], projects: { attachedRepos: () => [] },
    homeDir: path.join(root, 'home'), env: {
      CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex'),
    },
    requestTimeoutMs: 80,
  });
  const { call } = await boot(t, CREW, {}, CREW, {
    projectCandidates: service,
    discoveryConsent: { read: () => 'yes', write: () => 'yes' },
  });
  const originalReadDir = fs.promises.readdir;
  let started;
  const sourceStarted = new Promise(resolve => { started = resolve; });
  let releaseRead;
  const readReleased = new Promise(resolve => { releaseRead = resolve; });
  fs.promises.readdir = (directory, ...args) => {
    if (path.resolve(String(directory)) === realClaudeProjects) {
      started();
      // 闸门由测试放：发现到点放弃以后这读才落地，它读多久不进任何墙钟断言
      return readReleased.then(() => originalReadDir(directory, ...args));
    }
    return originalReadDir(directory, ...args);
  };
  t.after(() => { fs.promises.readdir = originalReadDir; releaseRead(); });

  const candidates = call('GET', '/api/projects/candidates');
  await Promise.race([
    sourceStarted,
    new Promise((resolve, reject) => setTimeout(() => reject(new Error('Claude read did not start')), 10_000)),
  ]);
  // 不排队：闸门还没放，健康检查就必须答得出来（预算只防真排队时挂死）
  const health = await Promise.race([
    call('GET', '/healthz'),
    new Promise((resolve, reject) => setTimeout(
      () => reject(new Error('healthz queued behind the slow Claude read')), 10_000,
    )),
  ]);
  assert.equal(health.status, 200);
  const discovered = await candidates;
  assert.deepEqual(discovered.body.skipped, [
    { source: 'claude-code', reason: 'timeout', count: 1 },
    { source: 'codex', reason: 'timeout', count: 1 },
  ]);
  releaseRead();
});

test('slow Codex session-directory reads honor the total deadline without queuing health', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-project-codex-slow-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessions = path.join(root, 'codex', 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const service = createProjectCandidates({
    getWorkspaces: () => [], getAgents: () => [], projects: { attachedRepos: () => [] },
    homeDir: path.join(root, 'home'), env: {
      CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex'),
    },
    requestTimeoutMs: 80,
  });
  const { call } = await boot(t, CREW, {}, CREW, {
    projectCandidates: service,
    discoveryConsent: { read: () => 'yes', write: () => 'yes' },
  });
  const originalReadDir = fs.promises.readdir;
  let started;
  const sourceStarted = new Promise(resolve => { started = resolve; });
  let releaseRead;
  const readReleased = new Promise(resolve => { releaseRead = resolve; });
  let slowRead = null;
  fs.promises.readdir = (directory, ...args) => {
    if (path.resolve(String(directory)) === path.resolve(sessions)) {
      started();
      // 闸门由测试放：发现到点放弃以后这读才落地，它读多久不进任何墙钟断言
      return (slowRead = readReleased.then(() => originalReadDir(directory, ...args)));
    }
    return originalReadDir(directory, ...args);
  };
  t.after(() => { fs.promises.readdir = originalReadDir; releaseRead(); });

  const candidates = call('GET', '/api/projects/candidates');
  await Promise.race([
    sourceStarted,
    new Promise((resolve, reject) => setTimeout(() => reject(new Error('Codex read did not start')), 10_000)),
  ]);
  // 不排队：闸门还没放，健康检查就必须答得出来（预算只防真排队时挂死）
  const health = await Promise.race([
    call('GET', '/healthz'),
    new Promise((resolve, reject) => setTimeout(
      () => reject(new Error('healthz queued behind the slow Codex read')), 10_000,
    )),
  ]);
  assert.equal(health.status, 200);
  const discovered = await candidates;
  assert.deepEqual(discovered.body.skipped,
    [{ source: 'codex', reason: 'timeout', count: 1 }]);
  releaseRead();
  await slowRead;
});

test('slow git filesystem reads honor the total discovery deadline', async (t) => {
  for (const operation of ['stat', 'realpath']) {
    await t.test(operation, async (t) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), `mousecrew-project-git-${operation}-`));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const repo = path.join(root, 'repo');
      fs.mkdirSync(repo);
      execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main']);
      const realRepo = fs.realpathSync(repo);
      let now = 0;
      // 产品给 git 子进程的期限也是从这条 deadline 折出来的（min(5 秒, deadline - now())），
      // 假钟停在 0 时它就是真 200 毫秒，而那台一次 git rev-parse 起进程要 90–170 毫秒 —— 太薄
      const deadlineMs = 5_000;
      const service = createProjectCandidates({
        getWorkspaces: () => [{ workDir: repo }], getAgents: () => [],
        projects: { attachedRepos: () => [] }, homeDir: path.join(root, 'home'),
        requestTimeoutMs: deadlineMs, now: () => now,
      });
      const { call } = await boot(t, CREW, {}, CREW, {
        projectCandidates: service,
        discoveryConsent: { read: () => 'unasked', write: () => 'yes' },
      });
      const original = fs.promises[operation];
      const repoPaths = new Set([path.resolve(repo), realRepo].map(value => path.resolve(value)));
      const reads = [];
      let repoReads = 0;
      let readStarted;
      const slowRead = new Promise(resolve => { readStarted = resolve; });
      let releaseRead;
      const readReleased = new Promise(resolve => { releaseRead = resolve; });
      let readCompleted = false;
      fs.promises[operation] = (...args) => {
        const target = path.resolve(String(args[0]));
        const counted = repoPaths.has(target);
        if (reads.length < 20) reads.push(`${counted ? '仓库' : '别的路径'} ${target}`);
        if (counted) {
          repoReads += 1;
          if (repoReads === 2) {
            readStarted();
            return readReleased.then(async () => {
              const result = await original(...args);
              readCompleted = true;
              return result;
            });
          }
        }
        return original(...args);
      };
      t.after(() => { fs.promises[operation] = original; releaseRead(); });
      const readDeadline = new Promise((resolve, reject) => {
        const timer = realTimer.setTimeout(() => reject(new Error(
          `${operation} 第 2 次读 ${15_000} 毫秒还没来；已看到 ${reads.length} 次读${
            reads.length ? `：\n  - ${reads.join('\n  - ')}` : '（一次都没有）'}\n`
            + `仓库这边认的写法：${[...repoPaths].join(' | ')}`,
        )), 15_000);
        timer.unref?.();
        t.after(() => realTimer.clearTimeout(timer));
      });
      t.mock.timers.enable({ apis: ['setTimeout'] });

      const discovery = call('GET', '/api/projects/candidates');
      try {
        await Promise.race([slowRead, readDeadline]);
      } catch (error) {
        now = deadlineMs;
        t.mock.timers.tick(deadlineMs);
        const answered = await Promise.race([
          discovery.then(response => response, failure => failure),
          new Promise(resolve => setImmediate(() => resolve(null))),
        ]);
        error.message = `${error.message}\n总期限那一下：${answered
          ? `${answered.status} skipped=${JSON.stringify(answered.body?.skipped)}`
          : '还没答（发现还在飞）'}`;
        throw error;
      }
      now = deadlineMs;
      t.mock.timers.tick(deadlineMs);
      const discovered = await discovery;
      assert.equal(readCompleted, false, 'the total deadline answers without waiting for the slow read');
      assert.deepEqual(discovered.body.candidates, []);
      assert.deepEqual(discovered.body.skipped,
        [{ source: 'git', reason: 'timeout', count: 1 }]);
    });
  }
});

test('a slow Codex metadata close honors the total discovery deadline and still closes the handle', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-project-codex-close-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main']);
  const codexHome = path.join(root, 'codex');
  const day = path.join(codexHome, 'sessions', '2026', '10', '24');
  fs.mkdirSync(day, { recursive: true });
  const session = path.join(day, 'rollout-close.jsonl');
  fs.writeFileSync(session, `${JSON.stringify({
    type: 'session_meta', payload: { cwd: repo, timestamp: '2026-10-24T00:00:00Z' },
  })}\n`);
  const service = createProjectCandidates({
    getWorkspaces: () => [], getAgents: () => [], projects: { attachedRepos: () => [] },
    homeDir: path.join(root, 'home'), env: {
      CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: codexHome,
    },
    requestTimeoutMs: 80,
  });
  const { call } = await boot(t, CREW, {}, CREW, {
    projectCandidates: service,
    discoveryConsent: { read: () => 'yes', write: () => 'yes' },
  });
  const originalOpen = fs.promises.open;
  let closeStarted;
  const closing = new Promise(resolve => { closeStarted = resolve; });
  let closeFinished;
  const closed = new Promise(resolve => { closeFinished = resolve; });
  let releaseClose;
  const closeReleased = new Promise(resolve => { releaseClose = resolve; });
  fs.promises.open = async (...args) => {
    const handle = await originalOpen(...args);
    if (path.resolve(String(args[0])) !== path.resolve(session)) return handle;
    return {
      read: (...readArgs) => handle.read(...readArgs),
      close: () => {
        closeStarted();
        // 闸门由测试放：发现到点放弃以后这关才落地，它关多久不进任何墙钟断言
        return closeReleased.then(() => handle.close().then(() => { closeFinished(); }));
      },
    };
  };
  t.after(() => { fs.promises.open = originalOpen; releaseClose(); });

  const candidates = call('GET', '/api/projects/candidates');
  await Promise.race([
    closing,
    new Promise((resolve, reject) => setTimeout(() => reject(new Error('Codex close did not start')), 10_000)),
  ]);
  // 不排队：闸门还没放，健康检查就必须答得出来（预算只防真排队时挂死）
  const health = await Promise.race([
    call('GET', '/healthz'),
    new Promise((resolve, reject) => setTimeout(
      () => reject(new Error('healthz queued behind the slow Codex close')), 10_000,
    )),
  ]);
  assert.equal(health.status, 200);
  const discovered = await candidates;
  assert.deepEqual(discovered.body.candidates, []);
  assert.deepEqual(discovered.body.skipped,
    [{ source: 'codex', reason: 'timeout', count: 1 }]);
  releaseClose();
  await closed;
});

test('project HTTP writes share the gate and expose rename, prefix, description, archive, and restore', async (t) => {
  const { call } = await boot(t, CREW, { projects: PROJECTS });
  const created = await call('POST', '/api/projects', { name: 'New Product', description: 'first' });
  assert.equal(created.status, 201);
  assert.deepEqual({
    name: created.body.name,
    prefix: created.body.prefix,
    folder: created.body.folder,
    description: created.body.description,
    archived: created.body.archived,
    repos: created.body.repos,
  }, {
    name: 'New Product', prefix: 'NP', folder: 'New Product', description: 'first', archived: false, repos: [],
  });
  const firstOrder = await newOrder(call, { project_id: created.body.id });
  assert.equal(firstOrder, 'NP-001');

  const changed = await call('PATCH', `/api/projects/${created.body.id}`, {
    name: 'Renamed Product', prefix: 'RNP', description: 'second',
  });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.folder, 'New Product');
  assert.equal(changed.body.description, 'second');
  assert.equal(await newOrder(call, { project_id: created.body.id }), 'RNP-001');
  assert.equal((await call('GET', `/api/orders/${firstOrder}`)).body.id, 'NP-001');

  assert.equal((await call('POST', `/api/projects/${created.body.id}/archive`, { archived: true })).status, 200);
  assert.equal((await call('GET', '/api/projects')).body.some(project => project.id === created.body.id), false);
  assert.equal((await call('GET', '/api/projects?archived=all')).body
    .find(project => project.id === created.body.id).archived, true);
  assert.equal((await call('POST', `/api/projects/${created.body.id}/archive`, { archived: false })).body.archived, false);

  const duplicate = await call('POST', '/api/projects', { name: 'Another', prefix: 'RNP' });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.error, 'prefix_taken');
  assert.match(duplicate.body.suggestion, /^[A-Z]{2,5}$/);
});

test('repository HTTP accepts a normal subdirectory and detaches a moved repository by its saved path', async (t) => {
  const { call } = await boot(t, CREW, { projects: PROJECTS });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-project-repo-http-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const nested = path.join(repo, 'src');
  const moved = path.join(root, 'repo-moved');
  fs.mkdirSync(nested, { recursive: true });
  execFileSync('git', ['init', '-q', repo]);

  const created = await call('POST', '/api/projects', {
    name: 'Nested Repository', prefix: 'NRE', repo: nested,
  });
  assert.equal(created.status, 201);
  assert.deepEqual(created.body.repos, [fs.realpathSync(repo)]);
  const saved = created.body.repos[0];
  fs.renameSync(repo, moved);

  const removed = await call('DELETE', `/api/projects/${created.body.id}/repos`, { path: saved });
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body.repos, []);
});