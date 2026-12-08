const { STATUS, deviceLinkErrorCode } = require('../src/routes/device-link');
const tailnetMessage = require('../kit/core/tailnet/tailnetMessage');

const EXIT_CODES = Object.freeze({
  status: 0, unlinked: 0, next_start: 0, manual_restart: 0, restarted: 0,
  invalid_command: 1,
  invalid_code: 10, revoked: 11, invalid_name: 12, invalid_address: 13,
  busy: 14, already_configured: 15, leave_incomplete: 16, existing_key: 17,
  main_device: 18, own_code: 19, files_changed: 20, not_linked: 21, rejoin_required: 22,
  unreachable: 23, local_unavailable: 24, write_failed: 25, delete_failed: 26,
  tailnet_not_installed: 27, tailnet_not_running: 28, tailnet_not_found: 29,
  tailnet_offline: 30, tailnet_error: 31,
  desktop_backend: 40, starting: 41, missing_config: 42, config_unavailable: 43,
  token_unavailable: 44, backend_unavailable: 45, restart_failed: 46, pending_connection: 47, backend_started: 48,
  runtime_unavailable: 49,
});

const MESSAGES = {
  invalid_code: '这段关联码用不了。请在主设备重出一段，复制完整后再贴。',
  unreachable: '连不上主设备。检查两台的 Tailscale、主设备的 App 是否开着，再试。',
  invalid_name: '这台的名字用不了。请用不超过 200 字、没有换行的名字。',
  local_unavailable: '读不到这台的设备钥匙记录。',
  write_failed: '关联文件没写成。', delete_failed: '关联文件没删成。',
  busy: '正在关联或退出连接，请稍后再试。',
  already_configured: '这台已经有家配置，请先退出连接。',
  leave_incomplete: '上次退出连接没做完，请先再退出一次。',
  existing_key: '这台已经有设备钥匙，请先处理现有连接。',
  main_device: '这台是主设备，不能关联到另一台。', own_code: '不能用这台自己出的关联码。',
  files_changed: '关联文件看不了或已经被改过，没改它们。',
  not_linked: '这台还没关联。', invalid_address: '主设备地址用不了。',
  rejoin_required: '这段旧连接需要退出后重新关联。', revoked: '主设备已取消这台的关联。',
};

function result(code, line, status = 0) {
  return { ok: status === 0, code, status, exitCode: EXIT_CODES[code], lines: [`[${code}] ${line}`] };
}

function linkFailure(error) {
  const code = deviceLinkErrorCode(error);
  return result(code, MESSAGES[code] || tailnetMessage(code), STATUS[code] || STATUS.unreachable);
}

function statusResult(value) {
  if (!value.address) return result('unlinked', '这台还没关联。');
  return result('status', [value.linked ? '已关联。' : '关联未生效。',
    `主设备：${value.mainName}（${value.address}）；这台：${value.name}；关联时刻：${value.createdAt}；`,
    value.filesMatch ? '关联文件和写入时一致。' : '关联文件已变更。'].join(''));
}

module.exports = { EXIT_CODES, result, linkFailure, statusResult };
