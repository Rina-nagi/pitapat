const LOAD_TIMEOUT_MS = 30_000;
const ABORTED_CODE = -3;

function loadError(code, description) {
  const name = String(description || '').replace(/^net::/, '') || `code ${code}`;
  const error = new Error(`Navigation failed (${code}): ${description}`);
  error.code = name;
  return error;
}

function browserLoadWait(contents) {
  const debuggerClient = contents.debugger;
  let settled = false;
  let timer;
  let resolvePromise;
  let rejectPromise;
  const cleanup = () => {
    clearTimeout(timer);
    contents.removeListener('did-finish-load', finish);
    contents.removeListener('did-navigate-in-page', finish);
    contents.removeListener('did-fail-load', fail);
    contents.removeListener('did-stop-loading', stopped);
    debuggerClient.removeListener('message', cdpMessage);
  };
  const finish = () => {
    if (settled) return;
    settled = true;
    cleanup();
    resolvePromise();
  };
  const abort = () => {
    clearTimeout(timer);
    if (!contents.isLoading()) finish();
  };
  const stopped = () => {
    if (!settled) finish();
  };
  const fail = (_event, code, description, _url, isMainFrame) => {
    if (settled || isMainFrame === false) return;
    if (code === ABORTED_CODE) return;
    settled = true;
    cleanup();
    rejectPromise(loadError(code, description));
  };
  const cdpMessage = (_event, method) => {
    if (method === 'Page.loadEventFired') finish();
  };
  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  promise.catch(() => {});
  contents.once('did-finish-load', finish);
  contents.once('did-navigate-in-page', finish);
  contents.on('did-fail-load', fail);
  contents.on('did-stop-loading', stopped);
  debuggerClient.on('message', cdpMessage);
  timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    cleanup();
    if (contents.isLoading()) contents.stop();
    const error = new Error('Browser navigation timed out');
    error.code = 'TIMEOUT';
    rejectPromise(error);
  }, LOAD_TIMEOUT_MS);
  return {
    promise,
    aborted: abort,
    cancel: () => {
      if (settled) return;
      settled = true;
      cleanup();
    },
  };
}

module.exports = browserLoadWait;
