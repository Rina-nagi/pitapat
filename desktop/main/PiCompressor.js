const { failure, cancelled, run } = require('./compressChunks');

function applyLine(line, state, chunk, totalChunks) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let event;
  try {
    event = JSON.parse(trimmed);
  } catch {
    throw failure(chunk, totalChunks, 'connection_error');
  }
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw failure(chunk, totalChunks, 'connection_error');
  }
  if (event.type === 'alive') return;
  if (event.type === 'done') {
    state.summary = event.summary;
    return;
  }
  if (event.type === 'failed') {
    state.category = event.category;
    return;
  }
  throw failure(chunk, totalChunks, 'connection_error');
}

function takeLines(buffer, state, chunk, totalChunks) {
  let at;
  let rest = buffer;
  while ((at = rest.indexOf('\n')) !== -1) {
    applyLine(rest.slice(0, at), state, chunk, totalChunks);
    rest = rest.slice(at + 1);
  }
  return rest;
}

async function readStream(body, { signal, chunk, totalChunks, state }) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      if (signal?.aborted) throw cancelled();
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      buffer = takeLines(buffer, state, chunk, totalChunks);
    }
    buffer += decoder.decode();
    takeLines(`${buffer}\n`, state, chunk, totalChunks);
  } catch (error) {
    if (signal?.aborted) throw cancelled();
    if (error.category) throw error;
    throw failure(chunk, totalChunks, 'connection_error');
  } finally {
    reader.releaseLock();
  }
}

class PiCompressor {
  constructor({ buildPrompt }) {
    if (typeof buildPrompt !== 'function') throw new TypeError('buildPrompt is required');
    this.buildPrompt = buildPrompt;
  }

  async compress({ chunks, signal, onProgress, post }) {
    if (typeof post !== 'function') throw new TypeError('post is required');
    return run({
      chunks,
      signal,
      onProgress,
      buildPrompt: this.buildPrompt,
      compressChunk: (prompt, context) => this._summarize(post, prompt, context),
    });
  }

  async _summarize(post, prompt, { signal, chunk, totalChunks }) {
    let response;
    try {
      response = await post(prompt, { signal });
    } catch {
      if (signal?.aborted) throw cancelled();
      throw failure(chunk, totalChunks, 'connection_error');
    }
    if (signal?.aborted) throw cancelled();
    if (!response || response.status !== 200 || !response.body) {
      throw failure(chunk, totalChunks, 'connection_error');
    }
    const state = { summary: null, category: null };
    await readStream(response.body, { signal, chunk, totalChunks, state });
    if (signal?.aborted) throw cancelled();
    if (typeof state.category === 'string') throw failure(chunk, totalChunks, state.category);
    if (typeof state.summary !== 'string' || !state.summary.trim()) {
      throw failure(chunk, totalChunks, 'connection_error');
    }
    return state.summary;
  }
}

module.exports = PiCompressor;