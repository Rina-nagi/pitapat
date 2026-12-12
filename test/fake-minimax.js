'use strict';

const http = require('node:http');
const { once } = require('node:events');
const { WebSocketServer } = require('ws');
const { until } = require('./fake-elevenlabs');

// 本机假 MiniMax，照官方文档：
// HTTP：POST /v1/get_voice 回三组声音和 base_resp（key 不对也是 HTTP 200 + status_code）；POST /v1/speech_to_text 收 multipart、按 state.stt 回。
// WebSocket /ws/v1/t2a_v2：连上回 connected_success → task_start 回 task_started → 每个 task_continue 回几包 task_continued
// （data.audio 是 hex，最后一包 is_final）；回的声音就是「这句的字#第几包」，测试拿它认是哪一句。
// 最后一次回完 120 秒没新事件就回 2201 并关连线，计时用全局 setTimeout，测试拿 t.mock.timers 拨；state.codes 里排的 2201 也照这样回完就关。
async function fakeMiniMax() {
  const state = {
    status: 200, code: 0, hang: false,
    voices: {
      system_voice: [{ voice_id: 'male-qn-qingse', voice_name: '青涩青年', description: [] }],
      voice_cloning: [], voice_generation: [],
    },
    stt: { status: 200, body: JSON.stringify({ text: '开饭时间', duration: 1, trace_id: 't' }) },
    rest: [], connections: [], received: [], sockets: new Set(),
    reject: 0, startCode: 0, codes: [], message: '', chunks: 2, aggregated: false, hold: false, held: [],
  };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    state.rest.push({ path: req.url, method: req.method, auth: req.headers.authorization, headers: req.headers, bytes });
    if (state.hang) return;
    if (req.url === '/v1/speech_to_text') {
      res.writeHead(state.stt.status, { 'Content-Type': 'application/json' });
      res.end(state.stt.body);
      return;
    }
    res.writeHead(state.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ...state.voices, base_resp: { status_code: state.code, status_msg: state.message || (state.code ? 'failed' : 'success') } }));
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    state.connections.push({ url: req.url, auth: req.headers.authorization });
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

  const failed = (code, message = state.message) => ({ event: 'task_failed', base_resp: { status_code: code, status_msg: message || 'failed' } });

  function serve(ws) {
    state.sockets.add(ws);
    let idle = null;
    const send = message => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message)); };
    const touch = () => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        send(failed(2201, 'Timeout disconnect'));
        ws.close(1000, '');
      }, 120000);
    };
    const act = step => (state.hold ? state.held.push(step) : step());
    send({ event: 'connected_success', session_id: 's', trace_id: 't', base_resp: { status_code: 0, status_msg: 'success' } });
    touch();
    ws.on('message', data => {
      const message = JSON.parse(String(data));
      state.received.push(message);
      touch();
      if (message.event === 'task_start') {
        if (state.startCode) send(failed(state.startCode));
        else send({ event: 'task_started', session_id: 's', base_resp: { status_code: 0, status_msg: 'success' } });
      }
      if (message.event === 'task_continue') {
        const code = state.codes.shift();
        if (code) {
          send(failed(code));
          if (code === 2201) ws.close(1000, '');
          return;
        }
        act(() => {
          const parts = Array.from({ length: state.chunks }, (_, i) => Buffer.from(`${message.text}#${i}`));
          for (const part of parts) send({ event: 'task_continued', data: { audio: part.toString('hex') }, is_final: false, base_resp: { status_code: 0, status_msg: '' } });
          const last = state.aggregated ? Buffer.concat(parts).toString('hex') : '';
          send({ event: 'task_continued', data: { audio: last }, is_final: true, extra_info: {}, base_resp: { status_code: 0, status_msg: '' } });
          touch();
        });
      }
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
    texts: () => state.received.filter(message => message.event === 'task_continue').map(message => message.text),
    release() {
      state.hold = false;
      for (const step of state.held.splice(0)) step();
    },
    send(message) { for (const ws of state.sockets) ws.send(JSON.stringify(message)); },
    drop(code = 1011, reason = '') { for (const ws of state.sockets) ws.close(code, reason); },
    async close() {
      state.closing = true;
      for (const ws of state.sockets) ws.terminate();
      await until(() => state.sockets.size === 0, '假 MiniMax 的连线都关了');
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

module.exports = { fakeMiniMax, until };
