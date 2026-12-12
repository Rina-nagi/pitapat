const BackgroundTaskManager = require('../core/background/task-manager');
const BackgroundTools = require('../core/background/BackgroundTools');

const SIGNAL_PREFIX = 'mousecrew-background:';

module.exports = function background(pi) {
  pi.registerFlag('mousecrew-background-ledger', {
    description: 'Absolute path to this window background-task ledger', type: 'string',
  });
  pi.registerFlag('mousecrew-background-log-dir', {
    description: 'Absolute path to this window background-task logs', type: 'string',
  });

  let manager = null;
  pi.on('session_start', (_event, ctx) => {
    const ledgerPath = pi.getFlag('mousecrew-background-ledger');
    const logDirectory = pi.getFlag('mousecrew-background-log-dir');
    if (typeof ledgerPath !== 'string') throw new Error('--mousecrew-background-ledger is required');
    if (typeof logDirectory !== 'string') throw new Error('--mousecrew-background-log-dir is required');
    manager = new BackgroundTaskManager({
      ledgerPath, logDirectory, cwd: ctx.cwd,
      onTask(type, task) {
        const report = type === 'observed' ? { type, taskId: task.id } : { type, task };
        ctx.ui.notify(`${SIGNAL_PREFIX}${JSON.stringify(report)}`, 'info');
      },
    });
  });
  pi.on('session_shutdown', async () => {
    const closing = manager;
    manager = null;
    if (closing) await closing.shutdown();
  });

  for (const tool of BackgroundTools.definitions) pi.registerTool({
    ...tool,
    async execute(_id, params) {
      if (!manager) throw new Error('background task session is not started');
      const value = await BackgroundTools.execute(manager, tool.name, params);
      return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], details: value };
    },
  });
};
