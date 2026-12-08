// previewFrameGuard.js — 主窗口里子框架（iframe）的地址边界：只认本机后台发的预览地址
// （http://127.0.0.1:<任意端口>/preview/<128 位 hex id>；本机和远处设备的后台在界面里都是 127.0.0.1:<端口>）。
// 同一个判断供两处用，「什么叫预览地址」只有这一份：onHeadersReceived 给预览响应让路
// （不拿渲染页那串 CSP 盖掉后台给的）、will-frame-navigate 把想去别处的子框架拦下。

function previewFrameGuard(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.port === '') return false;
  return /^\/preview\/[0-9a-f]{32}$/.test(url.pathname);
}

module.exports = previewFrameGuard;
