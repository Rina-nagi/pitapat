'use strict';

const { WebSocketServer } = require('ws');

const CALL_PATH = /^\/ws\/call\/([^/]+)$/;
const REASONS = { 401: 'Unauthorized', 404: 'Not Found', 409: 'Conflict', 410: 'Gone' };

function windowOf(url) {
  try { return decodeURIComponent(CALL_PATH.exec(url.pathname)[1]); } catch { return null; }
}

// 票在升级之前认：不过就回状态行断开，连接从没升级过。
function createCallSocket({ calls }) {
  const wss = new WebSocketServer({ noServer: true });

  function handleUpgrade(req, socket, head, url) {
    const window = windowOf(url);
    const admitted = window === null ? { status: 401 } : calls.admit(url.searchParams.get('ticket'), window);
    if (!admitted.reservation) {
      socket.write(`HTTP/1.1 ${admitted.status} ${REASONS[admitted.status]}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }
    socket.once('close', () => calls.release(admitted.reservation));
    wss.handleUpgrade(req, socket, head, ws => calls.attach(admitted.reservation, ws));
  }

  return { handles: url => CALL_PATH.test(url.pathname), handleUpgrade };
}

module.exports = { createCallSocket };
