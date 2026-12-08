const MESSAGES = Object.freeze({
  tailnet_not_installed: '这台没有装 Tailscale，连不上主设备',
  tailnet_not_running: '本机 Tailscale 没开或没登录，连不上主设备',
  tailnet_not_found: '在 Tailscale 里找不到这台主设备，可能已经移出这个 tailnet',
  tailnet_offline: '主设备现在不在 Tailscale 上（显示离线）',
  tailnet_error: '问本机 Tailscale 要地址时出错了',
});

function tailnetMessage(code) {
  return Object.hasOwn(MESSAGES, code) ? MESSAGES[code] : null;
}

module.exports = tailnetMessage;