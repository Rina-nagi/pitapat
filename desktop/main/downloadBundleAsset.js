const { createHash } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

function byteCounter(maxBytes, onBytes) {
  const sha256 = createHash('sha256');
  let bytes = 0;
  const stream = new Transform({
    transform(chunk, encoding, callback) {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        callback(new Error('下载的文件比清单允许的更大。'));
        return;
      }
      sha256.update(chunk);
      if (chunk.length) onBytes(bytes);
      callback(null, chunk);
    },
  });
  return { stream, result: () => ({ bytes, sha256: sha256.digest('hex') }) };
}

async function downloadBundleAsset(fetch, url, file, { signal, maxBytes, onBytes, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const idle = new AbortController();
  const requestSignal = AbortSignal.any([signal, idle.signal]);
  const startIdle = () => setTimer(() => idle.abort(new Error('下载超过 60 秒没有收到数据。')), 60_000);
  let timer = startIdle();
  try {
    const response = await fetch(url, { signal: requestSignal });
    if (!response.ok || !response.body) throw new Error('没能从发布页取到后台包。');
    const counter = byteCounter(maxBytes, bytes => {
      clearTimer(timer);
      timer = startIdle();
      onBytes?.(bytes);
    });
    await pipeline(Readable.fromWeb(response.body), counter.stream, createWriteStream(file, { flags: 'wx', mode: 0o600 }), {
      signal: requestSignal,
    });
    return counter.result();
  } catch (error) {
    requestSignal.throwIfAborted();
    throw error;
  } finally {
    clearTimer(timer);
  }
}

module.exports = downloadBundleAsset;
