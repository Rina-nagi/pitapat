const { assert, fs, http, path, runToExit, spawn, temporaryRoot, test, writeConfig } = require('./server-cli-helpers.cjs');


test('runToExit gives up on a server that never exits, names the command, and leaves no process behind', { timeout: 60_000 }, async (t) => {
  // 持管道的进程该由 runToExit 连树收掉；这条中途断了就由钩子兜底，钩子先登记，跑在 temporaryRoot 删目录之前。
  let holderPidFile = null;
  const killHolders = () => {
    const pids = new Set();
    if (holderPidFile) {
      try {
        for (const line of fs.readFileSync(holderPidFile, 'utf8').split('\n')) {
          if (line.trim()) pids.add(Number(line.trim()));
        }
      } catch { /* 还没写出这个文件，就没有要收的 */ }
    }
    for (const pid of pids) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* 已经不在 */ }
    }
  };
  t.after(killHolders);
  const { root, home } = temporaryRoot(t);
  const gone = async (pid) => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      try { process.kill(pid, 0); } catch { return true; }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return false;
  };
  const dataDir = path.join(root, 'never-exits');
  const reservation = http.createServer();
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  writeConfig(dataDir, { host: '127.0.0.1', port, tokenFile: path.join(dataDir, 'auth.json') });

  // 预算要装下子进程的起步（忙机器上 node 引导 + 起服务超 2 秒，收掉时 server.json 还没写）：
  // 给足起步的时间，放弃在「起来了但永远不退」上照原样发生
  await assert.rejects(
    runToExit(home, ['run', '--data-dir', dataDir], {}, 15_000),
    (error) => {
      assert.match(error.message, /bin\/mousecrew-server\.js run --data-dir /);
      assert.match(error.message, /等了 15 秒还没退出/);
      assert.match(error.message, /stdout: [\s\S]*stderr: /);
      return true;
    },
  );

  const pid = JSON.parse(fs.readFileSync(path.join(dataDir, 'server.json'), 'utf8')).pid;
  assert.equal(await gone(pid), true, 'the timed-out server process is gone');

  const status = await runToExit(home, ['service', 'status', '--data-dir', dataDir]);
  assert.equal(typeof status.code, 'number');
  assert.equal('signal' in status, true);
  assert.equal(typeof status.stdout, 'string');
  assert.equal(typeof status.stderr, 'string');

  // 第二段：进程被收了、它的输出管道却一直不关（管道被另一个进程握着）。
  // 这一支以前会无限等 close，到点必须照样结账。
  const pipeDataDir = path.join(root, 'pipes-stay-open');
  const pipeReservation = http.createServer();
  await new Promise(resolve => pipeReservation.listen(0, '127.0.0.1', resolve));
  const pipePort = pipeReservation.address().port;
  await new Promise(resolve => pipeReservation.close(resolve));
  writeConfig(pipeDataDir, { host: '127.0.0.1', port: pipePort, tokenFile: path.join(pipeDataDir, 'auth.json') });
  const holderScript = path.join(root, 'hold-pipes.cjs');
  holderPidFile = path.join(root, 'hold-pipes.pid');
  fs.writeFileSync(holderScript, [
    "if (!require('node:worker_threads').isMainThread) return;",
    "const { spawn } = require('node:child_process');",
    "const fs = require('node:fs');",
    "const env = { ...process.env };",
    "delete env.NODE_OPTIONS;", // 后代不许再背这个预载，否则每代又起一代
    "const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: ['ignore', 'inherit', 'inherit'], env });",
    'holder.unref();',
    'fs.appendFileSync(process.env.HOLDER_PID_FILE, `${holder.pid}\\n`);',
    '',
  ].join('\n'));
  const pipeStarted = Date.now();
  await assert.rejects(
    runToExit(home, ['run', '--data-dir', pipeDataDir],
      { NODE_OPTIONS: `--require ${holderScript}`, HOLDER_PID_FILE: holderPidFile }, 15_000),
    (error) => {
      assert.match(error.message, /等了 15 秒还没退出，已收掉它的进程树/);
      return true;
    },
  );
  assert.ok(Date.now() - pipeStarted < 25_000, 'the deadline settled while the pipe stayed open');
  const killedPid = JSON.parse(fs.readFileSync(path.join(pipeDataDir, 'server.json'), 'utf8')).pid;
  assert.equal(await gone(killedPid), true, 'the killed server is gone although a grandchild keeps its pipes');
  const holderPids = fs.readFileSync(holderPidFile, 'utf8').split('\n').filter(line => line.trim());
  assert.equal(holderPids.length, 1, 'exactly the one pipe holder this test created, not a chain of them');
  assert.equal(await gone(Number(holderPids[0])), true, 'runToExit collected the pipe holder along with the server');
});

test('runToExit says the tree was not fully collected when it cannot list the descendants', {
  skip: process.platform === 'win32' && 'Windows collects the tree with taskkill, not ps', timeout: 30_000,
}, async (t) => {
  const { root, home } = temporaryRoot(t);
  const sleeper = path.join(root, 'sleep.cjs');
  fs.writeFileSync(sleeper, 'setTimeout(() => {}, 60000);\n');
  const savedPath = process.env.PATH;
  process.env.PATH = path.join(root, 'no-ps-here');
  try {
    await assert.rejects(runToExit(home, [], {}, 3_000, { entry: sleeper, cwd: root }), (error) => {
      assert.match(error.message, /等了 3 秒还没退出，没收齐它的进程树：列不出它的后代（ps 起不来/);
      assert.doesNotMatch(error.message, /已收掉/);
      return true;
    });
  } finally {
    process.env.PATH = savedPath;
  }
});
