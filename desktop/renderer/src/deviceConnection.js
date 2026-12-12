const capabilities = { files: '看文件', logs: '看日志', 'agent-status-detail': '看小机在干什么', 'agent-restart-wake': '重启小机', 'standalone-tools': '小机的看板和待办工具', 'agent-commands': '命令行按钮', 'login-key-only': '只换钥匙' };
const reasons = { needs_key: '需要密码', unknown_host: '第一次连接这台设备', unresolved: '地址认不出来', unreachable: '连不上这台', dropped: '连不上这台：网络断了', no_backend: '那台上没找到 Pitapat 的后台', backend_unhealthy: '那台的后台没应答', forward_failed: '接不回这台电脑' };
export function deviceConnection(device) {
  if (!device) return { text: '设备已不在清单里', extra: '', retry: false };
  const { state, reason, kind, missing = [] } = device;
  if (kind === 'link' && reason === 'revoked') return { text: device.role === 'main' ? '主设备已取消这台的关联' : '已取消关联', extra: device.role === 'main' ? '本机的鼠照常。要重新关联，请先退出连接，再由主设备重出关联码。' : '这是旧记录；要重新关联，请重出关联码。', retry: false };
  let text = reasons[reason] || '连不上这台', extra = '', command;
  if (state === 'ready') {
    if (device.protocolGap === 'app_old') {
      text = '连着 · 这个 App 旧了';
      extra = '那台的后台比这个 App 新，有些地方可能用不了。先更新 App。';
      if (missing.length) extra += `那台缺这边要用的：${missing.map(name => capabilities[name] || name).join('、')}。先把那台的后台升一下。`;
    } else if (missing.length || device.protocolGap === 'backend_old') {
      text = '连着 · 那台的后台旧了';
      extra = missing.length
        ? `那台缺这边要用的：${missing.map(name => capabilities[name] || name).join('、')}。先把那台的后台升一下。`
        : '那台的后台接口比这个 App 旧，先把那台的后台升一下。';
    } else if (device.unknownCapabilities?.length) {
      text = '连着';
      extra = '那台的后台有这个 App 还不认得的新功能，更新 App 就能用上';
    } else {
      text = '连着';
    }
  } else if (state === 'connecting') text = kind === 'local' ? '正在启动…' : '正在连…';
  else if (state === 'disabled' || reason === 'user') text = '断开了';
  else if (kind === 'local' && state === 'backend_down') text = '后台没在跑';
  else if (kind === 'link') text = `${device.name}暂时连不上`;
  else if (['needs_key', 'unknown_host'].includes(reason)) {
    command = `ssh ${device.sshTarget}`;
    extra = reason === 'needs_key'
      ? `SSH 已找到这台，但当前登录方式需要密码。Pitapat 不替你输密码；先在终端里自己连一次：${command}，处理好登录方式后回来重试。`
      : `先通过可信渠道核对服务器的主机指纹，再决定是否信任；不要默认接受。Pitapat 不替你点「信任」。在终端里连接：${command}，核对后回来重试。`;
  } else if (reason === 'no_backend') extra = device.install?.offer === 'install' ? '那台上还没有 Pitapat 的后台，或者它没在跑。可以点「替我装上」。' : '那台上还没有 Pitapat 的后台，或者它没在跑。在那台上起好再点「再试一次」。';
  return { text, extra, command, retry: ['ssh', 'link'].includes(kind) && device.enabled !== false && !['ready', 'connecting', 'disabled'].includes(state) && reason !== 'user' };
}
export const deviceStateText = device => deviceConnection(device).text;
export function retrySeconds(device, now = Date.now()) {
  if (!deviceConnection(device).retry || device.retryAt == null) return null;
  const at = typeof device.retryAt === 'number' ? device.retryAt : Date.parse(device.retryAt);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - now) / 1000)) : null;
}
export function startingSeconds(device, now = Date.now()) {
  if (device?.kind !== 'local' || device.state !== 'connecting' || !Number.isFinite(device.startingSince)) return null;
  return Math.max(0, Math.floor((now - device.startingSince) / 1000));
}
export function connectionSummary(devices) {
  return devices.length === 1 && devices[0].kind === 'local' ? '这台电脑' : `${devices.length} 台设备`;
}
export function connectionHealth(devices) {
  const ready = devices.filter(device => device.state === 'ready').length;
  const disabled = devices.filter(device => device.state === 'disabled' || device.reason === 'user').length;
  const broken = devices.length - ready - disabled;
  return { tone: ready === devices.length ? 'ready' : ready ? 'partial' : 'down', text: broken ? `${broken} 台断了` : disabled ? `${disabled} 台已断开` : '已连接' };
}
export const deviceTone = device => device.state === 'ready' ? 'ready' : device.state === 'disabled' || device.reason === 'user' ? 'down' : 'partial';
export function connectionProgress(device) {
  const stage = ['ssh', 'backend', 'forward', 'check'].indexOf(device?.stage);
  const failedAt = { needs_key: 0, unknown_host: 0, unresolved: 0, unreachable: 0, dropped: 0, no_backend: 1, forward_failed: 2, backend_unhealthy: 3 }[device?.reason] ?? 0;
  const waitingForBackend = device?.install?.progress && device.state !== 'ready';
  const labels = waitingForBackend ? ['连上了', '还没找到那台的后台', '等后台起来后接回这台电脑', '等核对版本'] : ['连上了', '找到了那台的后台', '接回这台电脑了', '版本对得上'];
  return labels.map((text, index) => {
    let state = 'waiting';
    if (waitingForBackend) state = index === 0 ? 'done' : 'waiting';
    else if (device?.state === 'ready') state = index === 3 && (device.missing?.length || device.protocolGap === 'app_old' || device.protocolGap === 'backend_old') ? 'failed' : 'done';
    else if (device?.state === 'connecting') state = index < stage ? 'done' : index === stage ? 'current' : 'waiting';
    else if (device) state = index < failedAt ? 'done' : index === failedAt ? 'failed' : 'waiting';
    return { text, state };
  });
}
export function deviceOperationError(error) {
  return { invalid_target: '地址不合法，请填平时敲在 ssh 后面的那个词。', duplicate_target: '这个地址已经在清单里了。', unknown_device: '设备已不在清单里', forbidden: '请在主窗口里操作。' }[error?.code] || error?.message || '设备操作失败，请重试。';
}
