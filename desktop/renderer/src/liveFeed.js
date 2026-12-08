export const supportsLiveFeed = device => device?.capabilities?.includes('agent-live-feed') === true;
const sequence = value => Number.isSafeInteger(value) && value >= 0;

// One connection for every window on this backend. It owns the replay cursor, so a
// reconnect asks for exactly the gap: `?server=<the hello's server>&since=<last applied
// seq>`. The cursor belongs to the device, not to one connection, so dropping the stream
// (a phone leaving the page, a backend restarting) resumes from the last applied seq.
// Calls arrive in protocol order: open (hello), reset (a fresh cut), turn (one per window
// already running a turn), stale (that window fell out of the buffer), event.
// Protocol rules: events at or below the cursor are dropped; a replay (reset:false) may
// skip the windows it declares stale, so a jump is legal up to that hello's cut — and when
// every skipped frame belongs to a stale window the replay carries no numbered frame at all,
// so the first frame past the cut is judged against the cut itself, not against the cursor.
// Past the cut every later event must follow the one before it exactly, and a jump there is a
// real hole.
export function createLiveFeed({ subscribe, cursor = { server: null, last: -1 }, onOpen, onClose, onReset, onTurn, onStale, onEvent }) {
  let cut = -1, live = false;
  const stream = subscribe({
    route: () => cursor.server === null
      ? '/api/agents/events'
      : `/api/agents/events?server=${encodeURIComponent(cursor.server)}&since=${cursor.last}`,
    onState: (state, detail) => { if (state !== 'connected' && live) { live = false; onClose(detail); } },
    onEvent: (data, id) => {
      if (!data || typeof data !== 'object') return;
      if (data.type === 'hello') {
        if (typeof data.server !== 'string' || !sequence(data.seq) || typeof data.reset !== 'boolean') { stream.reconnect(); return; }
        const reset = data.reset || cursor.server === null || data.server !== cursor.server;
        cursor.server = data.server;
        cut = data.seq;
        if (reset) { cursor.last = data.seq; onReset(); }
        if (!live) { live = true; onOpen(); }
        return;
      }
      if (data.type === 'turn') { onTurn(data.windowId, data.turn); return; }
      if (data.type === 'stale') { onStale(data.windowId, data.turn); return; }
      const next = sequence(data.seq) ? data.seq : Number(id);
      if (!sequence(next) || next <= cursor.last) return;
      if (next > cut && next !== Math.max(cursor.last, cut) + 1) { stream.reconnect(); return; }
      cursor.last = next;
      if (typeof data.windowId === 'string') onEvent(data.windowId, data);
    },
  });
  return { close: () => stream.close(), reconnect: () => stream.reconnect() };
}