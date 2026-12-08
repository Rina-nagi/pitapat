'use strict';

const path = require('node:path');
const inspector = require('node:inspector');
const { Worker, isMainThread } = require('node:worker_threads');
const { StallRecord, recordInBook } = require('./main-thread-stall-record');
const { HEARTBEAT_MS } = require('./main-thread-stall-policy');

const watchers = new WeakMap();

function warn(book, error, report) {
  const text = `取栈失败：${error.message}`;
  try { book.append({ level: 'warn', kind: 'main-thread-stall', text }); }
  catch (writeError) {
    try { report('warn', `${text}；日志本写入失败：${writeError.message}`); }
    catch {}
  }
}

function recordFailure(book, store, error, report) {
  const record = store.read();
  if (!record) { warn(book, error, report); return; }
  const reported = recordInBook(book, record.frames ? record : { ...record,
    error: record.error ? `${record.error}; ${error.message}` : error.message });
  if (record.frames || !reported) warn(book, error, report);
  store.remove(record.id);
}

function attach(book, proc, directory, report) {
  if (proc !== process || !isMainThread || watchers.has(book)) return;
  const store = new StallRecord(directory);
  try {
    const previous = store.read();
    if (previous) { recordInBook(book, previous, true); store.remove(previous.id); }
    if (inspector.url()) return;
    start(book, directory, store, report);
  } catch (error) { warn(book, error, report); }
}

function start(book, directory, store, report) {
  const heartbeat = new SharedArrayBuffer(8);
  const beat = new BigInt64Array(heartbeat);
  Atomics.store(beat, 0, BigInt(Date.now()));
  const worker = new Worker(path.join(__dirname, 'main-thread-stall-worker.js'), { workerData: { heartbeat, directory } });
  const timer = setInterval(() => Atomics.store(beat, 0, BigInt(Date.now())), HEARTBEAT_MS);
  timer.unref();
  let stopped = false;
  let failed = null;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    process.off('exit', stop);
    worker.postMessage({ stop: true });
    watchers.delete(book);
  };
  const failure = error => {
    if (stopped || failed) return;
    failed = error;
    clearInterval(timer);
    worker.postMessage({ stop: true });
  };
  worker.on('message', message => {
    try {
      if (message.error) { failure(new Error(message.error)); return; }
      if (stopped || failed) return;
      recordInBook(book, message.record);
      worker.postMessage({ ack: message.record.id });
    } catch (error) { failure(error); }
  });
  worker.on('error', failure);
  worker.on('exit', code => {
    if (stopped) return;
    const error = failed || new Error(`看门线程退出 (${code})`);
    try { recordFailure(book, store, error, report); }
    catch (recordError) { warn(book, new Error(`${error.message}; 交接收尾: ${recordError.message}`), report); }
    finally { stop(); }
  });
  worker.unref();
  process.once('exit', stop);
  watchers.set(book, stop);
}

function detach(book) {
  watchers.get(book)?.();
}

module.exports = { attach, detach };
