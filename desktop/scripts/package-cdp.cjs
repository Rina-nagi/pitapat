async function packageCdp(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  const messages = [];
  let nextId = 0;
  let paused = null;
  function rejectPending(error) {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
  }
  socket.addEventListener('close', () => rejectPending(new Error('Package debugging connection closed.')));
  socket.addEventListener('error', () => rejectPending(new Error('Package debugging connection failed.')));
  socket.addEventListener('message', event => {
    let message;
    try { message = JSON.parse(event.data); }
    catch {
      rejectPending(new Error('Package debugger returned invalid JSON.'));
      socket.close();
      return;
    }
    if (['Log.entryAdded', 'Runtime.exceptionThrown', 'Runtime.consoleAPICalled'].includes(message.method)) messages.push(message);
    if (message.method === 'Debugger.paused') paused = message.params;
    if (message.method === 'Debugger.resumed') paused = null;
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new Error(JSON.stringify(message.error)));
    else request.resolve(message.result);
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.close(); reject(new Error('Package debugger did not connect.')); }, 30_000);
    socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Package debugger did not connect.')); }, { once: true });
  });
  function send(method, params) {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Package debugger timed out: ${method}`)); }, 30_000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evaluate(expression) {
    const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails));
    return response.result.value;
  }
  return { send, evaluate, messages, get paused() { return paused; }, close: () => socket.close() };
}

module.exports = packageCdp;
