// 桌面 App 的后台和后台版共用一块牌子：谁在跑、谁是那个家的主人。
// 牌子只由 src/lib/server-runtime.js 判、写、撤；这里从两个真进程各一头证明它成立。
const {
  SERVER_ENTRY, assert, cleanEnv, collect, failureFile, fs, path, runToExit, spawn,
  startServer, temporaryRoot, test, waitForStartup, writeConfig,
} = require('./server-cli-helpers.cjs');

const net = require('node:net');

const { requestShutdown } = require('../src/lib/shutdown-request');

const REPOSITORY_ROOT = path.join(__dirname, '..');
const SERVER_HOME_SEGMENTS = ['.config', 'mousecrew'];
const DESKTOP_KIND = 'desktop';
const VERSION = require('../package.json').version;

function signFile(home) {
  return path.join(home, ...SERVER_HOME_SEGMENTS, 'server.json');
}

function readSign(home) {
  try {
    return JSON.parse(fs.readFileSync(signFile(home), 'utf8'));
  } catch {
    return null;
  }
}

// 桌面 App 数据目录那一份：config 指向它自己的库和令牌文件，agents 一份最小名册。
function writeAppData(userData) {
  writeConfig(userData, {
    host: '127.0.0.1',
    port: 0,
    dbPath: path.join(userData, 'mousecrew.db'),
    archivePath: path.join(userData, 'group-archive.jsonl'),
    tokenFile: path.join(userData, 'auth.json'),
    telegramFile: path.join(userData, 'telegram.json'),
  });
  fs.writeFileSync(
    path.join(userData, 'auth.json'),
    `${JSON.stringify({ token: 'a'.repeat(64) })}\n`,
    { mode: 0o600 },
  );
  fs.writeFileSync(path.join(userData, 'agents.json'), `${JSON.stringify({
    agents: [{ id: 'worker', transport: 'local', workDir: '/tmp/worker' }],
  })}\n`);
}

// 桌面 App 起后台那一下：Electron 的 utilityProcess 会给孩子一个 process.parentPort，
// 这是「我是桌面 App 的后台」唯一的记号（src/server.js 按它分两条起法）。
function startDesktop(t, home, userData, extraEnv = {}) {
  const script = `process.parentPort = { on() {}, off() {}, postMessage() {} };
require(${JSON.stringify(SERVER_ENTRY)}).runDesktop().catch((error) => {
  console.error('\\nstartup refused: ' + error.message + '\\n');
  process.exit(1);
});`;
  const child = spawn(process.execPath, ['-e', script], {
    cwd: REPOSITORY_ROOT,
    env: cleanEnv(home, {
      MOUSECREW_CONFIG: path.join(userData, 'config.json'),
      MOUSECREW_AGENTS: path.join(userData, 'agents.json'),
      ...extraEnv,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const observed = collect(child);
  let stopped = false;
  const stop = async () => {
    if (stopped || child.exitCode !== null) return observed.closed;
    stopped = true;
    child.kill('SIGTERM');
    return observed.closed;
  };
  t.after(stop);
  return { child, stop, ...observed };
}

test('桌面 App 出来的后台在家里那块牌子上登记自己：后台版那几栏都在、令牌和日志指向自己那两份、退出就撤', { timeout: 60000 }, async (t) => {
  const { home } = temporaryRoot(t);
  const userData = path.join(home, 'Library', 'Application Support', 'mousecrew-desktop');
  fs.mkdirSync(userData, { recursive: true });
  writeAppData(userData);

  const desktop = startDesktop(t, home, userData);
  await waitForStartup(() => readSign(home)?.pid === desktop.child.pid,
    desktop.child, desktop.output, { describe: () => [`stderr: ${desktop.output().stderr}`] });
  const record = readSign(home);

  assert.equal(record.address, '127.0.0.1');
  assert.ok(Number.isInteger(record.port) && record.port > 0 && record.port < 65536);
  assert.equal(record.version, VERSION);
  assert.ok(!Number.isNaN(Date.parse(record.startedAt)));
  assert.equal(record.dataDir, userData);
  assert.equal(record.kind, DESKTOP_KIND);
  // SSH 那条路读的三栏：端口、令牌文件、日志文件都得有、都得是真的。
  assert.equal(record.tokenFile, path.join(userData, 'auth.json'));
  assert.equal(JSON.parse(fs.readFileSync(record.tokenFile, 'utf8')).token.length, 64);
  assert.equal(record.logFile, path.join(userData, 'server-log.jsonl'));
  assert.ok(fs.existsSync(record.logFile), '牌子上指的日志文件得是后台真在写的那份');
  assert.equal(fs.readFileSync(signFile(home), 'utf8').includes('a'.repeat(64)), false,
    '牌子上 ⛔ 带令牌');
  if (process.platform !== 'win32') assert.equal(fs.statSync(signFile(home)).mode & 0o777, 0o600);

  // 后台真在听，牌子上的端口就是它。
  const health = await fetch(`http://127.0.0.1:${record.port}/healthz`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).version, record.version);

  // 退出这条路：Windows 上 kill 是直接结束，收尾一行都不跑，所以照 App 的停法先请它自己收尾。
  const exit = process.platform === 'win32'
    ? await stopThroughSign(record, desktop)
    : await desktop.stop();
  assert.equal(exit.code, 0, exit.stderr);
  assert.equal(fs.existsSync(signFile(home)), false, '自己退出来，牌子跟着撤');
});

// 用牌子上那两栏（端口、令牌文件）真叫它收尾：这也是 SSH 那条路要读的那两栏真能用。
function stopThroughSign(record, desktop) {
  return requestShutdown({
    baseUrl: `http://127.0.0.1:${record.port}`,
    token: JSON.parse(fs.readFileSync(record.tokenFile, 'utf8')).token,
  }).then(async asked => {
    assert.equal(asked, true, '牌子上那两栏得真叫得动它');
    return desktop.closed;
  });
}

// Windows 上停后台有两条路：请它自己收尾（牌子跟着撤）、到点直接结束（收尾一行都不跑，牌子留下），
// 留下的那块由下一个起的认成旧的、盖成自己的。⛔ 只在 Mac / Linux 上跑的那条证明不了 Windows。
test('Windows 上两种停法：请它收尾撤牌子，直接结束留下的旧牌子由下一个盖掉', {
  timeout: 120000,
  skip: process.platform === 'win32' ? false : '只在 Windows 上有这两条停法',
}, async (t) => {
  const { home } = temporaryRoot(t);
  const userData = path.join(home, 'Library', 'Application Support', 'mousecrew-desktop');
  fs.mkdirSync(userData, { recursive: true });
  writeAppData(userData);

  const first = startDesktop(t, home, userData);
  await waitForStartup(() => readSign(home)?.pid === first.child.pid, first.child, first.output);
  const asked = await stopThroughSign(readSign(home), first);
  assert.equal(asked.code, 0, asked.stderr);
  assert.equal(fs.existsSync(signFile(home)), false, '请它收尾：牌子跟着撤');

  const killed = startDesktop(t, home, userData);
  await waitForStartup(() => readSign(home)?.pid === killed.child.pid, killed.child, killed.output);
  const left = readSign(home);
  killed.child.kill();
  await killed.closed;
  assert.deepEqual(readSign(home), left, '直接结束：收尾一行都不跑，牌子留在那儿');

  const after = startDesktop(t, home, userData);
  await waitForStartup(() => readSign(home)?.pid === after.child.pid, after.child, after.output);
  assert.notEqual(readSign(home).startedAt, left.startedAt, '下一个起的把旧牌子换成自己的');
  assert.equal((await stopThroughSign(readSign(home), after)).code, 0);
  assert.equal(fs.existsSync(signFile(home)), false);
});

test('后台版在跑时，桌面 App 的后台不起第二个：当场拒起、⛔ 再立一块牌子', { timeout: 90000 }, async (t) => {
  const { home } = temporaryRoot(t);
  const userData = path.join(home, 'Library', 'Application Support', 'mousecrew-desktop');
  fs.mkdirSync(userData, { recursive: true });
  writeAppData(userData);
  const standalone = await startServer(t, home, null);

  const desktop = startDesktop(t, home, userData);
  const exit = await desktop.closed;
  assert.equal(exit.code, 1, exit.stderr);
  assert.match(exit.stderr, /这台电脑上已经有后台在跑/);
  assert.match(exit.stderr, new RegExp(`PID ${standalone.child.pid}`));
  assert.match(exit.stderr, new RegExp(`http://127\\.0\\.0\\.1:${standalone.runtime.port}`));
  assert.equal(readSign(home).pid, standalone.child.pid, '牌子还是后台版那一块');
  assert.equal(fs.existsSync(path.join(userData, 'mousecrew.db')), false, '它没起成后台');
  // 先停掉后台版再让这棵树收尾：Windows 上库还开着的时候删临时目录会 EBUSY。
  assert.equal((await standalone.stop()).code, 0);
});

test('桌面 App 在跑时，后台版拒起：说清是这台桌面 App、地址在哪、⛔ 覆盖那块牌子', { timeout: 60000 }, async (t) => {
  const { home } = temporaryRoot(t);
  const userData = path.join(home, 'Library', 'Application Support', 'mousecrew-desktop');
  fs.mkdirSync(userData, { recursive: true });
  writeAppData(userData);
  const desktop = startDesktop(t, home, userData);
  await waitForStartup(() => readSign(home)?.pid === desktop.child.pid,
    desktop.child, desktop.output, { describe: () => [`stderr: ${desktop.output().stderr}`] });
  const desktopSign = readSign(home);

  const standaloneHome = path.join(home, ...SERVER_HOME_SEGMENTS);
  const refused = await runToExit(home, ['run']);
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /这台电脑上的桌面 App 正在跑/);
  assert.match(refused.stderr, new RegExp(`PID ${desktop.child.pid}`));
  assert.match(refused.stderr, new RegExp(`http://127\\.0\\.0\\.1:${desktopSign.port}`));
  assert.equal(refused.stderr.includes('a'.repeat(64)), false, '拒起的话里 ⛔ 带令牌');
  assert.deepEqual(readSign(home), desktopSign, '后台版没把它盖掉');
  assert.equal(fs.existsSync(failureFile(standaloneHome)), false,
    '被这块牌子挡住不算启动失败，⛔ 留一份失败记录');
  // 同上：这条里 App 还开着，走之前先停掉它（Windows 上 kill 拿不到退出码 0，走牌子上的门）。
  const exit = process.platform === 'win32'
    ? await stopThroughSign(desktopSign, desktop)
    : await desktop.stop();
  assert.equal(exit.code, 0, exit.stderr);
});

test('被强杀留下的旧牌子不挡下一次起：进程不在、或者那个端口上不是它，都当旧的', { timeout: 90000 }, async (t) => {
  const { home } = temporaryRoot(t);
  const userData = path.join(home, 'Library', 'Application Support', 'mousecrew-desktop');
  fs.mkdirSync(userData, { recursive: true });
  writeAppData(userData);
  const homeDir = path.join(home, ...SERVER_HOME_SEGMENTS);
  fs.mkdirSync(homeDir, { recursive: true });
  const stale = (patch) => fs.writeFileSync(signFile(home), `${JSON.stringify({
    pid: 2147483647,
    address: '127.0.0.1',
    port: 9,
    version: VERSION,
    startedAt: '2000-01-01T00:00:00.000Z',
    dataDir: userData,
    tokenFile: path.join(userData, 'auth.json'),
    logFile: path.join(userData, 'server-log.jsonl'),
    kind: DESKTOP_KIND,
    ...patch,
  })}\n`);

  // ① 进程早就不在了（kill -9 之后牌子上留下的就是这一种）。
  stale({});
  const afterKill = startDesktop(t, home, userData);
  await waitForStartup(() => readSign(home)?.pid === afterKill.child.pid,
    afterKill.child, afterKill.output, { describe: () => [`stderr: ${afterKill.output().stderr}`] });
  assert.equal(readSign(home).startedAt.includes('2000-01-01'), false, '换成了自己的');
  await afterKill.stop();

  // ② 牌子上那个进程还活着，但那个端口上回话的不是它。
  stale({ pid: process.pid, port: 1 });
  const afterReuse = startDesktop(t, home, userData);
  await waitForStartup(() => readSign(home)?.pid === afterReuse.child.pid,
    afterReuse.child, afterReuse.output, { describe: () => [`stderr: ${afterReuse.output().stderr}`] });
  await afterReuse.stop();
});

test('直接 node src/server.js 起的照今天来：同一个家里两个都起得来，⛔ 立 ⛔ 认那块牌子', { timeout: 120000 }, async (t) => {
  const { home } = temporaryRoot(t);
  const freePort = async () => {
    const socket = net.createServer();
    await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
    const { port } = socket.address();
    await new Promise(resolve => socket.close(resolve));
    return port;
  };

  const direct = (name, port) => {
    const dataDir = path.join(home, name);
    writeConfig(dataDir, { host: '127.0.0.1', port, tokenFile: path.join(dataDir, 'auth.json') });
    fs.writeFileSync(path.join(dataDir, 'agents.json'), `${JSON.stringify({
      agents: [{ id: 'worker', transport: 'local', workDir: '/tmp/worker' }],
    })}\n`);
    const child = spawn(process.execPath, [SERVER_ENTRY], {
      cwd: dataDir,
      env: cleanEnv(home, {
        MOUSECREW_CONFIG: path.join(dataDir, 'config.json'),
        MOUSECREW_AGENTS: path.join(dataDir, 'agents.json'),
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const observed = collect(child);
    const stop = async () => {
      if (child.exitCode === null) child.kill('SIGTERM');
      return observed.closed;
    };
    // 兜底：这条测试半路挂了也别把后台留在机器上（收尾钩在删临时目录之后跑，只按号收）。
    t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
    return { child, port, stop, ...observed };
  };

  // 一个一个起：第一份起好（座位也装完了）再起第二份。同一刻起来两份会抢着往这个家里
  // 装那几把座位（factory-seats 的并发安装），那是另一件事，不在这块牌子的门里。
  const waitReady = async (agent) => {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      if (agent.child.exitCode !== null) break;
      try {
        if ((await fetch(`http://127.0.0.1:${agent.port}/healthz`)).ok) return true;
      } catch { /* 还在起 */ }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return false;
  };
  const first = direct('one', await freePort());
  assert.equal(await waitReady(first), true, `第一份没起来：${first.output().stderr}`);
  assert.equal(fs.existsSync(signFile(home)), false, '直接起的不立牌子');
  const second = direct('two', await freePort());
  assert.equal(await waitReady(second), true, `这个家里已经有一份在跑，第二份被挡住了：${second.output().stderr}`);
  assert.equal(fs.existsSync(signFile(home)), false, '直接起的不立牌子');
  assert.equal(first.child.exitCode, null);
  // 同上：两份都停干净再让临时目录被删。
  await first.stop();
  await second.stop();
});