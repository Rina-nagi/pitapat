'use strict';

const { createRemoteBridge } = require('./remote-bridge');
const { createCallSocket } = require('./call-socket');
const { readTokenFile, tokenMatches } = require('../lib/require-token');

// 后台唯一的 upgrade 分发：再挂一个监听会被这里先 destroy 掉。
function attachUpgrades(server, { config, manager, logbook, calls }) {
  const bridge = config.remoteBridge?.enabled ? createRemoteBridge({
    manager, logbook,
    requireTokenValue: (presented) => {
      try { return tokenMatches(presented, readTokenFile(config.tokenFile)); }
      catch { return false; }
    },
  }) : undefined;
  const call = createCallSocket({ calls });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (bridge && url.pathname === '/ws/bridge') bridge.handleUpgrade(req, socket, head, url);
    else if (call.handles(url)) call.handleUpgrade(req, socket, head, url);
    else socket.destroy();
  });
  return bridge;
}

module.exports = { attachUpgrades };
