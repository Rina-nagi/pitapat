// system-service-common.js — the little the three platform files share: the
// names each manager registers the backend under, the words for a duration,
// and the two questions every install/status asks the data directory. 牌子怎么
// 判、怎么写、怎么撤只在 server-runtime.js 一份，这里只读它。

const runCommand = require('./run-command');
const { assertNoActiveServer, readRuntime } = require('./server-runtime');

// systemd (Linux); desktop/main/SshConnection.js keeps the same string.
const UNIT_NAME = 'mousecrew-server.service';
const { LAUNCHD_LABEL, SCHEDULED_TASK } = require('../../kit/core/startup/startupPaths');

function pickEnv(env, keys) {
  const picked = {};
  for (const key of keys) {
    if (typeof env[key] === 'string' && env[key]) picked[key] = env[key];
  }
  return picked;
}

function commandRunner(env, keys) {
  const base = keys ? pickEnv(env, keys) : { ...env };
  return async (command, args, options = {}) => {
    try {
      const result = await runCommand(command, args, {
        ...options,
        timeout: 30_000,
        env: { ...base, ...(options.env || {}) },
      });
      return { status: 0, ...result };
    } catch (error) {
      return {
        status: error.exitCode ?? null,
        stdout: error.stdout || '',
        stderr: error.stderr || '',
        error: Number.isInteger(error.exitCode) ? undefined : error,
      };
    }
  };
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.round(seconds));
  if (total < 60) return `${total} 秒`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} 小时${minutes % 60 ? ` ${minutes % 60} 分钟` : ''}`;
  return `${Math.floor(hours / 24)} 天`;
}

// A running backend only blocks an install when it is NOT this service's own:
// a reinstall over our own running service rewrites and restarts it. The alive
// question itself is the record's, never a guess of ours. `ownPidOf` (a pid, or
// a function asked only once something IS holding the directory) is the pid the
// manager says is its own — asking the manager is not part of a plain install.
async function foreignBackendLines(dataDir, ownPidOf) {
  let refusal;
  try {
    await assertNoActiveServer(dataDir);
  } catch (error) {
    refusal = error.message;
  }
  if (!refusal) return null;
  const ownPid = typeof ownPidOf === 'function' ? await ownPidOf() : ownPidOf;
  const record = readRuntime(dataDir);
  const recordPid = record && Number.isInteger(record.pid) ? record.pid : null;
  if (ownPid !== null && recordPid !== null && ownPid === recordPid) return null;
  return [`装不了：${refusal}`, '那是手起的一份——先把它停掉再装。'];
}

// The port belongs to the data directory this service was installed with, and
// only if the record there is this very PID — anything else is said, not shown.
function portLines(installedDir, pid, what) {
  if (!installedDir) return [`端口读不到（${what}里的数据目录读不出来）。`];
  let record = null;
  try {
    record = readRuntime(installedDir);
  } catch { /* stays null */ }
  if (record && record.pid === pid && Number.isInteger(record.port)) {
    return [`只听本机 127.0.0.1，端口 ${record.port}。`];
  }
  return ['端口读不到（数据目录里的运行记录和这份服务对不上）。'];
}

module.exports = {
  UNIT_NAME,
  LAUNCHD_LABEL,
  SCHEDULED_TASK,
  foreignBackendLines,
  formatDuration,
  portLines,
  commandRunner,
};
