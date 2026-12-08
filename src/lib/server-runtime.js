const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const RUNTIME_FILE = 'server.json';
const DESKTOP_KIND = 'desktop';
const startupPaths = require('../../kit/core/startup/startupPaths');
const STARTING_FILE = '.server-starting.json';
const ACTIVE_SERVER_CODE = 'MOUSECREW_SERVER_ACTIVE';
const STARTING_MAX_AGE_MS = 60_000;
const STARTING_OWNER_PREFIX = `${STARTING_FILE}.owner-`;
const STARTING_RECLAIM_PREFIX = `${STARTING_FILE}.reclaim-`;

function runtimeFile(dataDir) {
  return path.join(dataDir, RUNTIME_FILE);
}

// 桌面 App 和后台版都要认的同一个家：初次启动的那个人照这个写法找数据目录
// (bin/mousecrew-server.js)，桌面 App 的后台也把牌子立在这儿。
function serverHome() {
  return startupPaths.home(os.homedir());
}

function activeServerError(message) {
  const error = new Error(message);
  error.code = ACTIVE_SERVER_CODE;
  return error;
}

function processExists(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function readStartupClaim(file) {
  let claim;
  try {
    claim = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  if (!claim || typeof claim !== 'object' || Array.isArray(claim)
      || !Number.isSafeInteger(claim.pid) || claim.pid < 1
      || typeof claim.startedAt !== 'string' || !claim.startedAt
      || typeof claim.owner !== 'string' || !claim.owner) return null;
  return claim;
}

function serverUrl(address, port) {
  const host = address.includes(':') ? `[${address}]` : address;
  return `http://${host}:${port}`;
}

async function respondsAsRecordedServer(record) {
  if (typeof record.address !== 'string' || !record.address
      || !Number.isInteger(record.port) || record.port < 1
      || typeof record.version !== 'string' || !record.version) return false;
  try {
    const response = await fetch(`${serverUrl(record.address, record.port)}/healthz`, {
      signal: AbortSignal.timeout(1000),
    });
    if (!response.ok) return false;
    const health = await response.json();
    return health.ok === true && health.version === record.version;
  } catch {
    return false;
  }
}

function readRuntime(dataDir) {
  let record;
  try {
    record = JSON.parse(fs.readFileSync(runtimeFile(dataDir), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
  return record && typeof record === 'object' && !Array.isArray(record) ? record : null;
}

// 这块牌子上的后台还活着吗：只由两件事定——牌子上那个进程在、那个端口上回话的就是它。
// 被强杀留下的旧牌子（进程不在、端口上换了别人、文件是坏的）一律读不出来 ⇒ 下一个起的换成自己的。
async function activeServerAt(dataDir) {
  const record = readRuntime(dataDir);
  if (!record || !processExists(record.pid)) return null;
  return await respondsAsRecordedServer(record) ? record : null;
}

async function assertNoActiveServer(dataDir) {
  const record = await activeServerAt(dataDir);
  if (!record) return;
  const address = serverUrl(record.address, record.port);
  if (record.kind === DESKTOP_KIND) {
    throw activeServerError(`这台电脑上的桌面 App 正在跑（PID ${record.pid}，${address}），先停掉它再起后台版`);
  }
  throw activeServerError(`数据目录 ${dataDir} 已有后台在运行（PID ${record.pid}，${address}）`);
}

// 桌面 App 起的后台在起之前认牌子：这台已经有后台在跑（不管谁起的）就不起第二个。
// 开头那句是桌面 App 那头认这一种失败的记号，改它要一起改 desktop/main/startFailure.js。
async function assertNoActiveDesktopBackend() {
  const record = await activeServerAt(serverHome());
  if (!record) return;
  const who = record.kind === DESKTOP_KIND ? '另一个后台' : '后台版';
  throw activeServerError(`这台电脑上已经有后台在跑（${who}，PID ${record.pid}，${serverUrl(record.address, record.port)}），先停掉它再打开桌面 App`);
}

// 等着它真的在听。起挂、端口被占这些都在这个 promise 上报。
function waitForListening(server) {
  if (server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const listening = () => {
      server.off('error', failed);
      resolve();
    };
    const failed = (error) => {
      server.off('listening', listening);
      reject(error);
    };
    server.once('listening', listening);
    server.once('error', failed);
  });
}

// 立牌子：桌面 App 的后台起好、开始接请求那一刻调一次。牌子照后台版的形状写（一栏不少，
// 令牌文件和日志文件指向桌面 App 自己数据目录里真在用的那两份），多一栏 kind 说明是谁立的。
// ctx 是 src/server.js 起的那个后台，这里只读它的 server / serverManifest / config 三处。
// 它自己退出的每条路都要撤自己立的这块：pid 和 startedAt 都对得上才删。
function signDesktopServer(ctx) {
  const home = serverHome();
  const dataDir = path.dirname(ctx.config.dbPath);
  const { address, port } = ctx.server.address();
  const record = {
    pid: process.pid,
    address,
    port,
    version: ctx.serverManifest.version,
    startedAt: new Date().toISOString(),
    dataDir,
    tokenFile: ctx.config.tokenFile,
    logFile: path.join(dataDir, 'server-log.jsonl'),
    kind: DESKTOP_KIND,
  };
  writeRuntime(home, record);
  const drop = () => {
    try { removeRuntime(home, record); } catch { /* 撤不掉就留给下一个起的认成旧的 */ }
  };
  process.on('SIGINT', drop);
  process.on('SIGTERM', drop);
  process.once('exit', drop);
  return record;
}

function publishStartupClaim(dataDir, file, claim) {
  const pending = path.join(
    dataDir, `${STARTING_OWNER_PREFIX}${process.pid}-${claim.owner}.tmp`,
  );
  try {
    fs.writeFileSync(pending, `${JSON.stringify(claim)}\n`, { flag: 'wx', mode: 0o600 });
    // A hard link makes the fixed lock name appear only after the private file is complete.
    fs.linkSync(pending, file);
  } finally {
    try { fs.unlinkSync(pending); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

function namedStartupLinkOwner(entry, prefix, suffix = '') {
  if (!entry.startsWith(prefix) || (suffix && !entry.endsWith(suffix))) return null;
  const value = entry.slice(prefix.length, suffix ? -suffix.length : undefined);
  const separator = value.indexOf('-');
  const pidText = separator < 0 ? '' : value.slice(0, separator);
  const owner = separator < 0 ? '' : value.slice(separator + 1);
  if (!/^[1-9]\d*$/.test(pidText) || !owner) return null;
  const pid = Number.parseInt(pidText, 10);
  if (!Number.isSafeInteger(pid)) return null;
  return { pid, owner };
}

function cleanupAbandonedStartupLinks(dataDir) {
  for (const entry of fs.readdirSync(dataDir)) {
    const reclaimer = namedStartupLinkOwner(entry, STARTING_RECLAIM_PREFIX);
    const publisher = namedStartupLinkOwner(entry, STARTING_OWNER_PREFIX, '.tmp');
    const linkOwner = reclaimer || publisher;
    if (!linkOwner || processExists(linkOwner.pid)) continue;
    const file = path.join(dataDir, entry);
    if (publisher) {
      let claim;
      try {
        claim = readStartupClaim(file);
      } catch {
        continue;
      }
      if (!claim || claim.pid !== publisher.pid || claim.owner !== publisher.owner) continue;
    }
    try { fs.unlinkSync(file); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

function reclaimStartupClaim(dataDir, file) {
  const reclaim = path.join(
    dataDir, `${STARTING_RECLAIM_PREFIX}${process.pid}-${crypto.randomUUID()}`,
  );
  try {
    fs.linkSync(file, reclaim);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  try {
    let stat;
    let existing;
    try {
      stat = fs.statSync(reclaim);
      existing = readStartupClaim(reclaim);
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
    if (existing && processExists(existing.pid)) {
      throw activeServerError(`数据目录 ${dataDir} 已有后台正在启动（PID ${existing.pid}）`);
    }
    if (!existing && Date.now() - stat.mtimeMs < STARTING_MAX_AGE_MS) {
      throw activeServerError(`数据目录 ${dataDir} 的启动锁尚未完成；请稍后重试`);
    }
    let currentStat;
    try {
      currentStat = fs.statSync(file);
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
    // The private link pins the observed inode; nlink 2 makes this process its only reclaimer.
    if (stat.dev !== currentStat.dev || stat.ino !== currentStat.ino
        || stat.nlink !== 2 || currentStat.nlink !== 2) return false;
    fs.unlinkSync(file);
    return true;
  } finally {
    try { fs.unlinkSync(reclaim); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

function claimStartup(dataDir) {
  const file = path.join(dataDir, STARTING_FILE);
  const claim = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    owner: crypto.randomUUID(),
  };
  for (;;) {
    cleanupAbandonedStartupLinks(dataDir);
    try {
      publishStartupClaim(dataDir, file, claim);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    reclaimStartupClaim(dataDir, file);
  }
  return () => {
    try {
      const current = readStartupClaim(file);
      if (current && current.owner === claim.owner) fs.unlinkSync(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  };
}

function writeRuntime(dataDir, record) {
  const file = runtimeFile(dataDir);
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, file);
    fs.chmodSync(file, 0o600);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* absent */ }
    throw error;
  }
  return file;
}

function removeRuntime(dataDir, record) {
  const file = runtimeFile(dataDir);
  try {
    const current = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!current || typeof current !== 'object' || Array.isArray(current)) return;
    if (current.pid === record.pid && current.startedAt === record.startedAt) fs.unlinkSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
}

module.exports = {
  DESKTOP_KIND,
  ACTIVE_SERVER_CODE,
  RUNTIME_FILE,
  activeServerAt,
  assertNoActiveDesktopBackend,
  assertNoActiveServer,
  claimStartup,
  readRuntime,
  serverHome,
  signDesktopServer,
  waitForListening,
  reclaimStartupClaim,
  removeRuntime,
  runtimeFile,
  writeRuntime,
};
