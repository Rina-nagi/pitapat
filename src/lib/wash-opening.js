'use strict';

const path = require('node:path');
const { autoWashBlocked } = require('./auto-wash-pause');

async function openWashedSession(manager, id, runtime, { fsImpl, appRoot, config }) {
  if (autoWashBlocked(runtime)) return;
  try {
    const openingMessage = fsImpl.readFileSync(path.join(appRoot, 'kit', 'seat', 'opening-message.md'), 'utf8');
    await manager.sendBackgroundMessage(id, openingMessage, { showReply: true, caller: 'wash',
      freshness: () => ({ skip: autoWashBlocked(runtime) === 'manually_stopped', reason: 'window was stopped' }),
      ...(config.side?.parentThread ? { threadName: config.side.parentThread } : {}) });
  } catch (error) {
    manager._say?.('warn', `automatic wash opening reminder failed: ${error.message}`, { agent: id });
  }
}

module.exports = openWashedSession;
