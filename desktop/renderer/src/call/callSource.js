const SERVER_INTENTS = new Set(['hangup', 'mute', 'stop', 'retracted', 'retry', 'use-online-transcribe', 'redownload']);
const RETRY_DELAYS = Object.freeze([0, 1000, 2000, 4000, 8000]);
const UNREACHABLE = '连不上后台。';
const NOT_CONNECTED = '没接通，请重新拨打。';
const ticketRoute = agentId => `/api/agents/${encodeURIComponent(agentId)}/call-ticket`;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

function callUrl(baseUrl, agentId, ticket) {
  const url = new URL(`/ws/call/${encodeURIComponent(agentId)}`, baseUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('ticket', ticket);
  return url;
}

const refused = error => error?.name === 'NotAllowedError' || error?.name === 'SecurityError';
const heldElsewhere = error => error?.name === 'NotReadableError';

// 一通电话从拨通到挂断；连接意外断了就报上这通的编号接回，接不回才算断。
export function createCallSource({ client, agentId, host, capture, playback, WebSocketClass = globalThis.WebSocket }) {
  const listeners = new Set();
  let line = null, attempt = 0, ended = false, muted = false;
  let callId = null, refusal = '', awayAt = null, retrying = 0;
  const feed = event => { for (const listener of listeners) listener(event); };
  const current = mine => mine === attempt && !ended;
  const connection = value => feed({ type: 'connection', connection: value });

  function releaseLine() {
    const old = line;
    line = null;
    if (!old) return null;
    old.recorder?.stop();
    old.stopped = true;
    return old;
  }

  function hangUpLine() {
    const old = releaseLine();
    if (!old) return;
    if (old.socket.readyState === WebSocketClass.OPEN) old.socket.send(JSON.stringify({ type: 'hangup' }));
    old.socket.close(1000);
    playback.clear();
  }

  function dropped(mine, message) {
    if (!current(mine)) return;
    hangUpLine();
    connection({ state: 'dropped', message });
  }

  function cameBack() {
    if (awayAt !== null) feed({ type: 'away', seconds: Math.round((Date.now() - awayAt) / 1000) });
    awayAt = null;
    connection({ state: 'ok' });
  }

  function heard(mine, own, data) {
    if (!current(mine)) return;
    if (typeof data !== 'string') { playback.push(data); return; }
    let event;
    try { event = JSON.parse(data); } catch { console.warn('[call] 后台发来的通话事件读不了'); return; }
    if (event?.type === 'audio:clear') { playback.clear(); return; }
    if (event?.type === 'call') callId = event.id;
    if (event?.type === 'resumed') { cameBack(); return; }
    if (event?.type === 'muted') muted = event.muted === true;
    if (event?.type === 'connection' && event.connection?.state === 'dropped') own.closedByServer = true;
    feed(event);
  }

  function failedMicrophone(mine, own, error) {
    if (own.resume) {
      connection({ state: 'micfail', message: refused(error) ? refusal : heldElsewhere(error) ? '被别的 App 占着。' : String(error?.message || error) });
      return;
    }
    hangUpLine();
    feed({ type: 'problem', problem: refused(error) ? { kind: 'microphone', message: refusal } : { kind: 'capture', message: `收不到麦克风的声音：${error?.message || error}` } });
  }

  async function record(mine, own) {
    try {
      const recorder = await capture(pcm => {
        if (!muted && own.socket.readyState === WebSocketClass.OPEN) own.socket.send(pcm);
      });
      if (own.stopped) recorder.stop(); else own.recorder = recorder;
      return true;
    } catch (error) {
      if (current(mine) && !own.stopped) failedMicrophone(mine, own, error);
      return false;
    }
  }

  function connect(mine, url, resume) {
    const socket = new WebSocketClass(url);
    socket.binaryType = 'arraybuffer';
    const own = { socket, opened: false, stopped: false, recorder: null, closedByServer: false, resume };
    line = own;
    socket.onmessage = ({ data }) => heard(mine, own, data);
    return new Promise((resolve, reject) => {
      socket.onopen = () => { own.opened = true; resolve(); if (current(mine)) void record(mine, own); };
      socket.onclose = () => {
        if (!own.opened) { if (line === own) releaseLine(); reject(new Error(NOT_CONNECTED)); return; }
        if (own.stopped || own.closedByServer || line !== own) return;
        if (callId) lost(); else dropped(mine, '和后台的连接断了。');
      };
    });
  }

  async function openLine(mine, body) {
    const { ticket } = await client.api(ticketRoute(agentId), { method: 'POST', body });
    const { baseUrl } = await client.connection();
    if (current(mine)) await connect(mine, callUrl(baseUrl, agentId, ticket), Boolean(body));
  }

  async function reconnect() {
    const mine = ++attempt;
    retrying = mine;
    let failure = null;
    try {
      for (const [index, delay] of RETRY_DELAYS.entries()) {
        connection(awayAt === null ? { state: 'reconnecting', attempt: index + 1 } : { state: 'back' });
        await pause(delay);
        if (!current(mine)) return;
        try { await openLine(mine, { resume: callId }); return; } catch (error) { failure = error; }
        if (!current(mine)) return;
        if (failure?.code === 'call_gone') { dropped(mine, failure.message); return; }
      }
      const message = failure?.status ? failure.message : UNREACHABLE;
      if (awayAt === null) dropped(mine, message); else connection({ state: 'lost', message });
    } finally {
      if (retrying === mine) retrying = 0;
    }
  }

  function lost() {
    if (releaseLine()) playback.clear();
    void reconnect();
  }

  async function restartMicrophone() {
    const own = line;
    own.recorder?.stop();
    own.recorder = null;
    own.resume = true;
    if (await record(attempt, own) && line === own) cameBack();
  }

  function comeBack() {
    if (ended || callId === null || retrying === attempt) return undefined;
    playback.wake();
    if (line?.socket.readyState === WebSocketClass.OPEN) return restartMicrophone();
    return reconnect();
  }

  function stepAway() {
    if (!ended && callId !== null && awayAt === null) awayAt = Date.now();
  }

  async function dial() {
    const mine = ++attempt;
    hangUpLine();
    muted = false;
    callId = null;
    awayAt = null;
    feed({ type: 'problem', problem: null });
    connection({ state: 'ok' });
    feed({ type: 'muted', muted: false });
    feed({ type: 'phase', phase: 'connect' });
    try {
      const access = await host.microphone();
      if (!current(mine)) return;
      refusal = access.message;
      if (!access.granted) { feed({ type: 'problem', problem: { kind: 'microphone', message: access.message } }); return; }
      await openLine(mine);
    } catch (error) {
      dropped(mine, error?.message || NOT_CONNECTED);
    }
  }

  function send(intent) {
    if (ended) return undefined;
    if (intent.type === 'redial') return dial();
    if (intent.type === 'come-back') return comeBack();
    if (!SERVER_INTENTS.has(intent.type)) return undefined;
    if (intent.type === 'hangup') { close(); return undefined; }
    if (intent.type === 'mute') muted = intent.muted === true;
    if (line?.socket.readyState === WebSocketClass.OPEN) line.socket.send(JSON.stringify(intent));
    return undefined;
  }

  function close() {
    if (ended) return;
    hangUpLine();
    ended = true;
    playback.close();
  }

  return Object.freeze({
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    send,
    start: dial,
    stepAway,
    comeBack,
    close,
  });
}
