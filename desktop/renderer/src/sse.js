import { apiUrl } from './phoneApiRoute.js';

// A single parser and transport for both room and group streams. Credentials never enter URLs.
// Must be at least the backend's BUFFER_BYTES (src/lib/agent-live-feed.js): an event the backend
// keeps but this parser rejects is replayed from the same cursor on every reconnect, forever.
export const SSE_EVENT_LIMIT = 8 * 1024 * 1024;
export function createSSEParser(onEvent) {
  let buffer = '', data = [], type = 'message', id, afterCR = false;
  const line = value => {
    if (!value) { if (data.length) onEvent({ event: type, data: data.join('\n'), ...(id === undefined ? {} : { id }) }); data = []; type = 'message'; id = undefined; return; }
    if (value.startsWith(':')) return;
    const colon = value.indexOf(':');
    const field = colon < 0 ? value : value.slice(0, colon);
    let content = colon < 0 ? '' : value.slice(colon + 1);
    if (content.startsWith(' ')) content = content.slice(1);
    if (field === 'data') data.push(content);
    if (field === 'event') type = content;
    if (field === 'id' && !content.includes('\0')) id = content;
  };
  return chunk => {
    for (const character of chunk) {
      if (afterCR && character === '\n') { afterCR = false; continue; }
      afterCR = false;
      if (character === '\r' || character === '\n') { line(buffer); buffer = ''; afterCR = character === '\r'; }
      else buffer += character;
      if (buffer.length + data.reduce((n, item) => n + item.length, 0) > SSE_EVENT_LIMIT) throw new Error('Stream event exceeds the size limit');
    }
  };
}
export function subscribeSSE({ route, getConnection, onEvent, onState, fetchImpl = fetch, retryMs = 750 }) {
  const controller = new AbortController();
  let timer, wake, attempt;
  const sleep = ms => new Promise(resolve => { wake = resolve; timer = setTimeout(resolve, ms); });
  const done = (async () => {
    let failures = 0;
    while (!controller.signal.aborted) {
      let reader;
      try {
        const config = await getConnection();
        if (controller.signal.aborted) break;
        attempt = new AbortController();
        const target = typeof route === 'function' ? route() : route;
        const response = await fetchImpl(apiUrl(config, target), { signal: attempt.signal, redirect: 'error', headers: { Authorization: `Bearer ${config.token}`, Accept: 'text/event-stream' } });
        if (!response.ok) throw new Error(`Stream HTTP ${response.status}`);
        if (!response.headers.get('content-type')?.includes('text/event-stream')) throw new Error('Expected an event stream');
        reader = response.body.getReader();
        const decoder = new TextDecoder();
        const parse = createSSEParser(({ data, id }) => { if (!attempt.signal.aborted) onEvent(JSON.parse(data), id); });
        onState?.('connected');
        while (!controller.signal.aborted && !attempt.signal.aborted) {
          const { value, done: ended } = await reader.read();
          if (ended) { parse(decoder.decode()); throw new Error('Stream disconnected'); }
          parse(decoder.decode(value, { stream: true })); failures = 0;
        }
        if (!controller.signal.aborted) throw new Error('Stream reconnect requested');
      } catch (error) {
        if (!controller.signal.aborted) onState?.('reconnecting', error.message);
      } finally { await reader?.cancel().catch(() => {}); reader?.releaseLock(); }
      if (!controller.signal.aborted) await sleep(Math.min(15000, retryMs * 2 ** Math.min(failures++, 5)));
    }
  })();
  return { reconnect() { attempt?.abort(); clearTimeout(timer); wake?.(); }, close() { controller.abort(); attempt?.abort(); clearTimeout(timer); wake?.(); }, done };
}
