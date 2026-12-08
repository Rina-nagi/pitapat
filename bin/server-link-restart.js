const { activeServerAt } = require('../src/lib/server-runtime');
const { request } = require('./server-link-http');
const { result } = require('./server-link-result');
const { STATUS } = require('../src/routes/device-link');

const CONNECT_WAIT_MS = 30_000;

async function waitForConnection(dataDir, linked, oldRecord, waitMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const record = await activeServerAt(dataDir);
    if (record && (record.pid !== oldRecord.pid || record.startedAt !== oldRecord.startedAt)) {
      try {
        const state = await request(record, '/api/home-group', undefined, Math.max(1, deadline - Date.now()));
        if (linked ? state.connected === true : state.enabled === false) return true;
      } catch {}
    }
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, Math.min(250, Math.max(0, deadline - Date.now()))));
  }
}

async function afterChange(command, value, record, service) {
  const done = command.link === 'join' ? '已关联' : '已退出连接';
  if (!value.needsRestart) return result('unlinked', '这台还没关联，不用重起。');
  if (!record) return result('next_start', `${done}；下次起后台就会生效。敲 mousecrew-server run --data-dir ${JSON.stringify(command.dataDir)}。`);
  let pid;
  try { pid = await service.runningPid(); } catch { pid = null; }
  if (pid !== record.pid) return result('manual_restart', `${done}；这个后台在前台跑着或认不出由谁管着（PID ${record.pid}），停掉再起一次就会生效。`);
  const restarted = await service.restart();
  if (!restarted.ok) return result('restart_failed', `${done}、文件已写好；${restarted.lines.join(' ')}`, STATUS.unreachable);
  let connected;
  try { connected = await waitForConnection(command.dataDir, command.link === 'join', record, CONNECT_WAIT_MS); }
  catch {
    return result('runtime_unavailable', `${done}、文件已写好；这台后台的登记文件没读成，连接状态不明。检查数据目录的权限。不要再用关联码，请先查关联状态。`, STATUS.unreachable);
  }
  return connected ? result('restarted', `${done}、已重起、${command.link === 'join' ? '已接上主设备' : '已断开'}。`)
    : result('pending_connection', `${done}、已重起，${command.link === 'join' ? '还没接上主设备' : '还没确认断开'}；不要再用关联码重试，请查关联状态。`, STATUS.unreachable);
}

module.exports = { afterChange, CONNECT_WAIT_MS };
