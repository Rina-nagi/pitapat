const { ROOT, SERVER_CLI, assert, cleanEnv, collect, fs, path, spawn, temporaryRoot, test, waitFor, writeConfig } = require('./server-cli-helpers.cjs');


test('startup claim publication cannot expose an incomplete owner to a competing CLI', async (t) => {
  const { root, home } = temporaryRoot(t);
  const dataDir = path.join(root, 'state');
  const publicationPaused = path.join(root, 'publication-paused');
  const releasePublication = path.join(root, 'release-publication');
  const checkedFile = path.join(root, 'checked');
  const releaseCheck = path.join(root, 'release-check');
  const publicationPreload = path.join(root, 'pause-claim-publication.cjs');
  const checkPreload = path.join(root, 'pause-after-check.cjs');
  writeConfig(dataDir, {
    host: '127.0.0.1', port: 0, tokenFile: path.join(dataDir, 'auth.json'),
  });
  fs.writeFileSync(publicationPreload, `
const fs = require('node:fs');
const path = require('node:path');
const originalWrite = fs.writeFileSync;
const originalLink = fs.linkSync;
let intercepted = false;
function pause() {
  intercepted = true;
  originalWrite(${JSON.stringify(publicationPaused)}, 'yes');
  while (!fs.existsSync(${JSON.stringify(releasePublication)})) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}
fs.writeFileSync = function(file, data, options) {
  if (!intercepted && typeof file === 'string'
      && path.basename(file) === '.server-starting.json' && options?.flag === 'wx') {
    const fd = fs.openSync(file, options.flag, options.mode);
    try { pause(); return originalWrite(fd, data); } finally { fs.closeSync(fd); }
  }
  return originalWrite(file, data, options);
};
fs.linkSync = function(existing, target) {
  if (!intercepted && typeof target === 'string'
      && path.basename(target) === '.server-starting.json') pause();
  return originalLink(existing, target);
};
`);
  fs.writeFileSync(checkPreload, `
const fs = require('node:fs');
const runtime = require(${JSON.stringify(path.join(ROOT, 'src', 'lib', 'server-runtime'))});
const original = runtime.assertNoActiveServer;
runtime.assertNoActiveServer = async (...args) => {
  await original(...args);
  fs.writeFileSync(${JSON.stringify(checkedFile)}, 'yes');
  while (!fs.existsSync(${JSON.stringify(releaseCheck)})) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};
`);

  function spawnServer(preload) {
    const child = spawn(process.execPath, [
      '--require', preload, SERVER_CLI, 'run', '--data-dir', dataDir,
    ], {
      cwd: ROOT,
      env: cleanEnv(home),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const observed = collect(child);
    t.after(() => {
      if (child.exitCode === null) child.kill('SIGTERM');
      return observed.closed;
    });
    return { child, ...observed };
  }

  const first = spawnServer(publicationPreload);
  await waitFor(() => fs.existsSync(publicationPaused), first.child, first.output);
  const second = spawnServer(checkPreload);
  await waitFor(() => fs.existsSync(checkedFile), second.child, second.output);

  fs.writeFileSync(releasePublication, 'yes');
  const runtimeFile = path.join(dataDir, 'server.json');
  await waitFor(() => {
    if (first.child.exitCode !== null) return true;
    try { return JSON.parse(fs.readFileSync(runtimeFile, 'utf8')).pid === first.child.pid; } catch { return false; }
  }, first.child, first.output);
  if (first.child.exitCode === null) first.child.kill('SIGTERM');
  const firstExit = await first.closed;

  fs.writeFileSync(releaseCheck, 'yes');
  await waitFor(() => {
    try { return JSON.parse(fs.readFileSync(runtimeFile, 'utf8')).pid === second.child.pid; } catch { return false; }
  }, second.child, second.output);
  assert.notEqual(firstExit.code, 0);
  assert.match(firstExit.stderr, /已有后台正在启动/);
});

test('a stale startup observer cannot remove a newer live claim', async (t) => {
  const { root, home } = temporaryRoot(t);
  const dataDir = path.join(root, 'state');
  const reclaimPaused = path.join(root, 'reclaim-paused');
  const releaseReclaim = path.join(root, 'release-reclaim');
  const checkedFile = path.join(root, 'checked');
  const releaseCheck = path.join(root, 'release-check');
  const reclaimPreload = path.join(root, 'pause-stale-reclaim.cjs');
  const checkPreload = path.join(root, 'pause-after-check.cjs');
  writeConfig(dataDir, {
    host: '127.0.0.1', port: 0, tokenFile: path.join(dataDir, 'auth.json'),
  });
  fs.writeFileSync(path.join(dataDir, '.server-starting.json'), `${JSON.stringify({
    pid: 2147483647,
    startedAt: '2000-01-01T00:00:00.000Z',
    owner: 'dead-owner',
  })}\n`, { mode: 0o600 });
  fs.writeFileSync(reclaimPreload, `
const fs = require('node:fs');
const path = require('node:path');
const originalLink = fs.linkSync;
const originalRename = fs.renameSync;
let intercepted = false;
function pause() {
  intercepted = true;
  fs.writeFileSync(${JSON.stringify(reclaimPaused)}, 'yes');
  while (!fs.existsSync(${JSON.stringify(releaseReclaim)})) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}
fs.linkSync = function(existing, target) {
  if (!intercepted && path.basename(existing) === '.server-starting.json'
      && path.basename(target).startsWith('.server-starting.json.reclaim-')) pause();
  return originalLink(existing, target);
};
fs.renameSync = function(existing, target) {
  if (!intercepted && path.basename(existing) === '.server-starting.json') pause();
  return originalRename(existing, target);
};
`);
  fs.writeFileSync(checkPreload, `
const fs = require('node:fs');
const runtime = require(${JSON.stringify(path.join(ROOT, 'src', 'lib', 'server-runtime'))});
const original = runtime.assertNoActiveServer;
runtime.assertNoActiveServer = async (...args) => {
  await original(...args);
  fs.writeFileSync(${JSON.stringify(checkedFile)}, 'yes');
  while (!fs.existsSync(${JSON.stringify(releaseCheck)})) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};
`);

  function spawnServer(preload) {
    const child = spawn(process.execPath, [
      '--require', preload, SERVER_CLI, 'run', '--data-dir', dataDir,
    ], {
      cwd: ROOT,
      env: cleanEnv(home),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const observed = collect(child);
    t.after(() => {
      if (child.exitCode === null) child.kill('SIGTERM');
      return observed.closed;
    });
    return { child, ...observed };
  }

  const staleObserver = spawnServer(reclaimPreload);
  await waitFor(
    () => fs.existsSync(reclaimPaused), staleObserver.child, staleObserver.output,
  );
  const newOwner = spawnServer(checkPreload);
  await waitFor(() => fs.existsSync(checkedFile), newOwner.child, newOwner.output);

  fs.writeFileSync(releaseReclaim, 'yes');
  const runtimeFile = path.join(dataDir, 'server.json');
  await waitFor(() => {
    if (staleObserver.child.exitCode !== null) return true;
    try {
      return JSON.parse(fs.readFileSync(runtimeFile, 'utf8')).pid === staleObserver.child.pid;
    } catch { return false; }
  }, staleObserver.child, staleObserver.output);

  fs.writeFileSync(releaseCheck, 'yes');
  await waitFor(() => {
    if (newOwner.child.exitCode !== null) return true;
    try { return JSON.parse(fs.readFileSync(runtimeFile, 'utf8')).pid === newOwner.child.pid; } catch { return false; }
  }, newOwner.child, newOwner.output);

  assert.notEqual(staleObserver.child.exitCode, null, 'the stale observer kept startup ownership');
  assert.notEqual(staleObserver.child.exitCode, 0);
  assert.match(staleObserver.output().stderr, /已有后台正在启动/);
  assert.equal(newOwner.child.exitCode, null, newOwner.output().stderr);
});