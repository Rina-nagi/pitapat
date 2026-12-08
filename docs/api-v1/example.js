'use strict';

// 最小例子：拿码换钥匙 → 连实时流 → 发一句 → 收回复 → 点一次允许 → 断开再从编号续上。
// 只用 Node 自带的（18 以上的 fetch、crypto），不装任何包。
// 用法：node docs/api-v1/example.js <后台地址> <配对码> <窗口编号> [要发的话]
//   例：node docs/api-v1/example.js https://my-mac.tailnet.ts.net:8443 AbC... main-window 你好

const crypto = require('node:crypto');

async function api(base, token, method, route, body) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${base}/api/v1${route}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = response.status === 204 ? null : await response.json();
  if (!response.ok) throw new Error(`${method} ${route} → ${response.status} ${data && data.error}`);
  return data;
}

async function pair(base, code, name) {
  const { token, phone } = await api(base, null, 'POST', '/phone/pair', { code, name });
  return { token, phoneId: phone.id };
}

function dataOf(frame) {
  const lines = frame.split('\n').filter(line => line.startsWith('data:'));
  return lines.length ? JSON.parse(lines.map(line => line.slice(5).trimStart()).join('\n')) : null;
}

// cursor 记着 hello 给的 server 和处理过的最后一条 seq；下回连带上它们，后台从 seq 的下一条补起。
// 到了还没处理就断开的那几条不算，靠续传补回来。
function remember(cursor, event) {
  if (event.type === 'hello') {
    if (event.reset || event.server !== cursor.server) cursor.seq = event.seq;
    cursor.server = event.server;
  } else if (Number.isInteger(event.seq)) {
    cursor.seq = event.seq;
  }
}

function streamRoute(cursor) {
  if (!cursor.server) return '/api/v1/agents/events';
  return `/api/v1/agents/events?server=${encodeURIComponent(cursor.server)}&since=${cursor.seq}`;
}

async function readFrames(response, deliver) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, '\n');
    for (let end = buffer.indexOf('\n\n'); end !== -1; end = buffer.indexOf('\n\n')) {
      const event = dataOf(buffer.slice(0, end));
      buffer = buffer.slice(end + 2);
      if (event) deliver(event);
    }
  }
}

function openStream(base, token, cursor) {
  const controller = new AbortController();
  const queue = [], waiting = [];
  let failure = null;
  const settle = () => {
    while (waiting.length && (queue.length || failure)) {
      const { resolve, reject } = waiting.shift();
      if (queue.length) resolve(queue.shift()); else reject(failure);
    }
  };
  const fail = error => {
    failure = failure || error;
    settle();
  };
  const deliver = event => {
    queue.push(event);
    settle();
  };
  const headers = { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' };
  fetch(base + streamRoute(cursor), { headers, signal: controller.signal })
    .then(response => {
      if (!response.ok) throw new Error(`实时流 → ${response.status}`);
      return readFrames(response, deliver);
    })
    .then(() => fail(new Error('实时流被后台断开了')), fail);
  const next = () => new Promise((resolve, reject) => {
    waiting.push({ resolve, reject });
    settle();
  });
  return {
    async waitFor(match) {
      for (;;) {
        const event = await next();
        remember(cursor, event);
        if (match(event)) return event;
      }
    },
    close: () => controller.abort(),
  };
}

async function askUser(approval) {
  const readline = require('node:readline/promises');
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await prompt.question('允许吗？y 允许这一次 / s 这次会话都允许 / 别的 拒绝：');
    return { y: 'allow', s: 'allow_session' }[answer.trim().toLowerCase()] || 'deny';
  } finally {
    prompt.close();
  }
}

// 一轮以 reply 收尾，出错以 error 收尾；中间要你确认的话，先断开流、问你、把你的决定发回去，再从编号续上。
async function run({ base, code, windowId, message = '你好', decide = askUser, log = console.log }) {
  const { token } = await pair(base, code, '最小例子');
  log('拿到钥匙');
  const cursor = { server: null, seq: -1 };
  const result = { token, text: '', approvals: [], resumes: [] };
  const ofWindow = event => event.windowId === windowId;
  let replayed = null;
  const turnStep = event => {
    if (replayed && Number.isInteger(event.seq)) replayed.push(event);
    if (ofWindow(event) && event.type === 'chunk') result.text += event.text;
    return ofWindow(event) && ['approval', 'reply', 'error'].includes(event.type);
  };
  let stream = openStream(base, token, cursor);
  try {
    result.hello = await stream.waitFor(event => event.type === 'hello');
    await api(base, token, 'POST', `/agent/${encodeURIComponent(windowId)}/chat`, { message });
    let event = await stream.waitFor(turnStep);
    while (event.type === 'approval') {
      result.approvals.push(event);
      log(`要你确认：${event.tool}${event.input === undefined ? '' : ` ${event.input}`}`);
      stream.close();
      const since = cursor.seq;
      const decision = await decide(event);
      const route = `/agent/${encodeURIComponent(windowId)}/approval/${encodeURIComponent(event.requestId)}`;
      await api(base, token, 'POST', route, { decision });
      stream = openStream(base, token, cursor);
      replayed = [];
      const hello = await stream.waitFor(frame => frame.type === 'hello');
      result.resumes.push({ since, decision, hello, replayed });
      event = await stream.waitFor(turnStep);
    }
    if (event.type === 'error') throw new Error(`窗口出错：${event.text || '详见电脑上的窗口'}`);
    result.reply = event;
    log(`这一轮说完：${event.text}`);
    return result;
  } finally {
    stream.close();
  }
}

// 自己的后台收推送：X-Mousecrew-Signature 是 sha256= 加上「时间戳.原始正文」的 HMAC-SHA256，
// 钥匙是登记时拿到的 secret 字符串本身（不要先解码）。正文要用收到的原始字节，别先解析再拼回去。
function verifyWebhook(secret, timestamp, signature, rawBody, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!/^\d+$/.test(String(timestamp)) || Math.abs(nowSeconds - Number(timestamp)) > 300) return false;
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`;
  const given = Buffer.from(String(signature));
  return given.length === expected.length && crypto.timingSafeEqual(given, Buffer.from(expected));
}

if (require.main === module) {
  const [base, code, windowId, message] = process.argv.slice(2);
  if (!base || !code || !windowId) {
    console.error('用法：node docs/api-v1/example.js <后台地址> <配对码> <窗口编号> [要发的话]');
    process.exit(2);
  }
  run({ base, code, windowId, message }).catch(error => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = { api, pair, openStream, run, verifyWebhook };
