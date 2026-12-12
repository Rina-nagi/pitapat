'use strict';

const http = require('node:http');
const { once } = require('node:events');
const { WebSocketServer } = require('ws');

// 本机假 ElevenLabs：REST 列声音、核声音；multi-stream-input 照官方文档的协议回：
// 收 text / flush / close_context，flush 时回几块 audio，close_context 时回 isFinal；
// 整条连接 20 秒没收到消息就关掉（文档的 inactivity_timeout 默认值），计时用全局 setTimeout，测试拿 t.mock.timers 拨。
// 收尾要等两头的连线真关完：没关完的 ws 计时器留到下一条测试，撞上 t.mock.timers 就清不掉、白挂 30 秒。
async function fakeElevenLabs() {
  const state = {
    voices: [{ voice_id: 'built-in', category: 'premade' }, { voice_id: 'own', category: 'cloned' }],
    name: '我的声音', status: 200, reject: 0, hold: false, chunks: 2,
    rest: [], connections: [], received: [], open: new Set(), maxOpen: 0, held: [], sockets: new Set(),
  };
  const server = http.createServer((req, res) => {
    req.resume();
    state.rest.push({ path: req.url, key: req.headers['xi-api-key'] });
    res.writeHead(state.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.url.startsWith('/v2/voices') ? { voices: state.voices } : { name: state.name }));
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    state.connections.push({ url: req.url, key: req.headers['xi-api-key'] });
    if (state.closing) {
      socket.destroy();
      return;
    }
    if (state.reject) {
      socket.end(`HTTP/1.1 ${state.reject} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => serve(ws));
  });

  function serve(ws) {
    state.sockets.add(ws);
    let idle = null;
    const touch = () => {
      clearTimeout(idle);
      idle = setTimeout(() => ws.close(1000, 'inactivity'), 20000);
    };
    const texts = new Map();
    const act = (id, step) => (state.hold ? state.held.push(Object.assign(step, { context: id })) : step());
    touch();
    ws.on('message', data => {
      const message = JSON.parse(String(data));
      state.received.push(message);
      touch();
      const id = message.context_id;
      if (typeof message.text === 'string') {
        if (!state.open.has(id)) {
          state.open.add(id);
          state.maxOpen = Math.max(state.maxOpen, state.open.size);
        }
        texts.set(id, (texts.get(id) || '') + message.text);
      }
      if (message.flush) act(id, () => {
        for (let i = 0; i < state.chunks; i++) {
          ws.send(JSON.stringify({ audio: Buffer.from(`${id}#${i}`).toString('base64'), isFinal: null, contextId: id }));
        }
      });
      if (message.close_context) act(id, () => {
        state.open.delete(id);
        ws.send(JSON.stringify({ isFinal: true, contextId: id }));
      });
    });
    ws.on('close', () => {
      clearTimeout(idle);
      state.sockets.delete(ws);
    });
  }

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    state,
    origin: `http://127.0.0.1:${server.address().port}`,
    release(context) {
      if (context) {
        const steps = state.held.filter(step => step.context === context);
        state.held = state.held.filter(step => step.context !== context);
        for (const step of steps) step();
        return;
      }
      state.hold = false;
      for (const step of state.held.splice(0)) step();
    },
    send(message) { for (const ws of state.sockets) ws.send(JSON.stringify(message)); },
    drop(code = 1011, reason = '') { for (const ws of state.sockets) ws.close(code, reason); },
    async close() {
      state.closing = true;
      for (const ws of state.sockets) ws.terminate();
      await until(() => state.sockets.size === 0, '假 ElevenLabs 的连线都关了');
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

// 网络事件要真时间，拨时钟的测试里也只用 setImmediate 等。
async function until(check, label) {
  for (let i = 0; i < 50000; i++) {
    if (check()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error(`等不到：${label}`);
}

module.exports = { fakeElevenLabs, until };
