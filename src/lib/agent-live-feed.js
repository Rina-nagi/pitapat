const HEARTBEAT_MS = 15_000;
const COALESCE_MS = 50;
const BUFFER_EVENTS = 20_000;
const BUFFER_BYTES = 8 * 1024 * 1024;

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
  Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
};

function frame(seq, json) {
  return `id: ${seq}\ndata: ${json}\n\n`;
}

function dataFrame(data) {
  return `data: ${JSON.stringify(data)}\n\n`;
}

function stamped(data) {
  return data && typeof data === 'object' && data.ts === undefined
    ? { ...data, ts: new Date().toISOString() }
    : data;
}

function restOf(event) {
  const keys = Object.keys(event).filter(key => key !== 'text' && key !== 'ts').sort();
  return JSON.stringify(keys.map(key => [key, event[key]]));
}

function coalescedKind(event) {
  if (typeof event.text !== 'string') return null;
  if (event.type === 'chunk') return 'chunk';
  if (event.type === 'thinking' && event.phase === 'delta') return 'thinking';
  return null;
}

function heartbeat(res) {
  const timer = setInterval(() => { try { res.write(':\n\n'); } catch { /* closing */ } }, HEARTBEAT_MS);
  return () => clearInterval(timer);
}

function createAgentLiveFeed({ manager, serverStartedAt, backgroundPrefixes }) {
  const listeners = new Set();
  const subscribers = new Map();
  const backlog = [];
  const dropped = new Map();
  const pending = new Map();
  let lastSeq = 0;
  let backlogBytes = 0;

  function detach(client, destroy) {
    if (client.detached) return;
    client.detached = true;
    listeners.delete(client);
    client.res.removeListener('drain', client.drain);
    if (client.stopHeartbeat) client.stopHeartbeat();
    if (destroy) client.res.destroy();
  }

  function lagged(client) {
    for (const [window, max] of dropped) {
      if (max <= client.cursor) continue;
      const until = client.staleUntil.get(window);
      if (until !== undefined && max <= until) continue;
      return true;
    }
    return false;
  }

  function pump(client) {
    if (client.detached) return;
    if (lagged(client)) {
      detach(client, true);
      return;
    }
    if (client.blocked) return;
    const floor = backlog.length ? backlog[0].seq : client.cursor + 1;
    let index = Math.max(0, client.cursor + 1 - floor);
    for (; index < backlog.length; index += 1) {
      const entry = backlog[index];
      if (entry.seq <= client.cursor) continue;
      client.cursor = entry.seq;
      const until = client.staleUntil.get(entry.window);
      if (until !== undefined && entry.seq <= until) continue;
      try {
        if (!client.res.write(frame(entry.seq, entry.json))) {
          client.blocked = true;
          return;
        }
      } catch {
        detach(client);
        return;
      }
    }
  }

  function write(client, text) {
    try {
      if (!client.res.write(text)) client.blocked = true;
    } catch {
      detach(client);
      return false;
    }
    return !client.detached;
  }

  function record(window, event) {
    lastSeq += 1;
    const json = JSON.stringify({ ...event, windowId: window, seq: lastSeq });
    const entry = { seq: lastSeq, window, json, size: Buffer.byteLength(frame(lastSeq, json)) };
    backlog.push(entry);
    backlogBytes += entry.size;
    while (backlog.length && (backlog.length > BUFFER_EVENTS || backlogBytes > BUFFER_BYTES)) {
      const gone = backlog.shift();
      backlogBytes -= gone.size;
      dropped.set(gone.window, Math.max(dropped.get(gone.window) || 0, gone.seq));
    }
    return entry;
  }

  function emit(window, event) {
    record(window, event);
    for (const client of [...listeners]) pump(client);
    for (const listener of [...(subscribers.get(window) || [])]) listener(event);
  }

  function subscribe(window, listener) {
    if (!subscribers.has(window)) subscribers.set(window, new Set());
    subscribers.get(window).add(listener);
    return () => {
      const set = subscribers.get(window);
      set?.delete(listener);
      if (set?.size === 0) subscribers.delete(window);
    };
  }

  function flush(window) {
    const waiting = pending.get(window);
    if (!waiting) return;
    clearTimeout(waiting.timer);
    pending.delete(window);
    emit(window, waiting.event);
  }

  function publish(window, data) {
    const event = stamped(data);
    const kind = coalescedKind(event);
    const waiting = pending.get(window);
    if (waiting) {
      if (kind && waiting.kind === kind && waiting.rest === restOf(event)) {
        waiting.event.text += event.text;
        return;
      }
      flush(window);
    }
    if (!kind) {
      emit(window, event);
      return;
    }
    const timer = setTimeout(() => flush(window), COALESCE_MS);
    timer.unref?.();
    pending.set(window, { kind, rest: restOf(event), event: { ...event }, timer });
  }

  function readTurn(runtime, id) {
    return runtime.readTurnSnapshot({ hiddenText: backgroundPrefixes.get(id) || '' });
  }

  function snapshotFor(id) {
    const runtime = manager.instances.get(id);
    return runtime ? readTurn(runtime, id) : null;
  }

  function open(req, res) {
    for (const window of [...pending.keys()]) flush(window);
    const since = Number(req.query.since);
    const reset = req.query.server !== serverStartedAt || !Number.isInteger(since)
      || since < 0 || since > lastSeq;
    const cut = lastSeq;
    const staleUntil = new Map();
    if (!reset) {
      for (const [window, max] of dropped) if (max > since) staleUntil.set(window, cut);
    }
    const client = {
      res, cursor: reset ? cut : since, staleUntil, blocked: false, detached: false, stopHeartbeat: null,
      drain: () => { client.blocked = false; pump(client); },
    };
    res.writeHead(200, SSE_HEADERS);
    if (!write(client, dataFrame({ type: 'hello', server: serverStartedAt, seq: cut, reset }))) return;
    if (reset) {
      for (const id of manager.instances.keys()) {
        const turn = snapshotFor(id);
        if (turn && !write(client, dataFrame({ type: 'turn', windowId: id, turn }))) return;
      }
    } else {
      for (const [window, until] of staleUntil) {
        if (!write(client, dataFrame({ type: 'stale', windowId: window, turn: snapshotFor(window) }))) return;
      }
    }
    listeners.add(client);
    client.stopHeartbeat = heartbeat(res);
    res.on('drain', client.drain);
    req.on('close', () => detach(client));
    pump(client);
  }

  function stop() {
    for (const waiting of pending.values()) clearTimeout(waiting.timer);
    pending.clear();
  }

  manager.on('manager:destroy', stop);

  return { publish, open, stop, subscribe };
}

module.exports = { createAgentLiveFeed, BUFFER_BYTES };