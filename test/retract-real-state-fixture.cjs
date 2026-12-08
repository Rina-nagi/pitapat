'use strict';

const { assert, boot, EventEmitter, flushEventLoop, fs, normalizeAgent, os, PassThrough, path } = require('./routes-helpers.cjs');
const backgroundExtension = require('../kit/pi/background');
const { piSignal } = require('./fixtures/pi-fixture');

async function startBackground(t, root, runtime) {
  const handlers = {}, tools = {};
  const context = { cwd: root, isIdle: () => false, ui: { notify(message) {
    for (const signal of runtime.runner.translate({ type: 'extension_ui_request', method: 'notify', message })) runtime._handleSignal(signal);
  } } };
  backgroundExtension({ registerFlag() {}, getFlag: name => name === 'mousecrew-background-ledger'
    ? path.join(root, 'tasks.json') : path.join(root, 'task-logs'),
  on: (name, fn) => { handlers[name] = fn; }, registerTool: tool => { tools[tool.name] = tool; }, sendMessage() {} });
  handlers.session_start({}, context);
  t.after(() => handlers.session_shutdown());
  const task = (await tools.background_run.execute('start', { command: 'sleep 30', waitSeconds: 0 })).details;
  assert.equal(task.status, 'running');
  assert.equal(runtime.backgroundTaskCount(), 1);
  return async () => {
    await handlers.session_shutdown();
    handlers.session_shutdown = async () => {};
  };
}

module.exports = { startBackground };
