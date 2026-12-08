'use strict';

const fs = require('node:fs');
const { open } = require('../../src/db');
const { createSideThreads } = require('../../src/lib/side-threads');
const { createThreadWatchStore } = require('../../src/lib/thread-watch-store');
const { createThreadWatcher } = require('../../src/lib/thread-watcher');

const [mode, dbPath, deliveryPath] = process.argv.slice(2);
const store = open(dbPath);
const watches = createThreadWatchStore({ store });
const threads = createSideThreads({ store });
const agent = {
  id: 'main', workspace: 'seat', transport: 'local',
  workspaceIdentity: { id: 'mouse', name: 'Mouse', aliases: [] },
};
const manager = {
  list: () => mode === 'recover' ? [agent] : [],
  get: (id) => id === agent.id ? agent : null,
  status: () => mode === 'recover'
    ? { main: { state: 'idle', queueLength: 0, washLocked: false } }
    : {},
};
const dispatcher = {
  deliverDirect: async (_id, text, options) => {
    options.onStart();
    fs.appendFileSync(deliveryPath, `${text}\n`);
  },
};
const watcher = createThreadWatcher({ watches, threads, manager, dispatcher });

async function waitFor(read, label) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function main() {
  if (mode === 'arm') {
    store.thread.create.run('强杀恢复线', 'mouse', 'building', 'public', 'main', '', '等结果', null, '', '', null, '');
    watches.create({
      thread: '强杀恢复线', owner: 'mouse', waiting_for: '等强杀后的首拍',
      fire_at: new Date(Date.now() - 1_000).toISOString(),
    });
  }
  watcher.start();
  const row = await waitFor(() => watches.list().find((item) => item.thread === '强杀恢复线'
    && ['active', 'firing'].includes(item.state)), 'watch row');
  await waitFor(() => watches.get(row.id)?.state === (mode === 'arm' ? 'firing' : 'done'), `${mode} state`);
  process.send?.({ state: watches.get(row.id).state });
  if (mode === 'arm') await new Promise((resolve) => setInterval(resolve, 60_000));
  watcher.stop();
  store.close();
  process.disconnect?.();
}

main().catch((error) => {
  process.send?.({ error: error.stack || error.message });
  process.exitCode = 1;
});
