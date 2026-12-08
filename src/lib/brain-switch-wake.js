'use strict';

const fs = require('node:fs');
const path = require('node:path');

const CARRIED_HANDOFF = new Set(['handoff', 'prewrite']);
const OPENING_WITH_HANDOFF = 'opening-message.md';
const OPENING_NO_HANDOFF = 'opening-no-handoff.md';

function createBrainSwitchWake({ manager, appRoot = path.resolve(__dirname, '..', '..'), fsImpl = fs }) {
  function openingText(carried) {
    const file = CARRIED_HANDOFF.has(carried) ? OPENING_WITH_HANDOFF : OPENING_NO_HANDOFF;
    return { file, text: fsImpl.readFileSync(path.join(appRoot, 'kit', 'seat', file), 'utf8') };
  }

  async function wake(event) {
    if (event.ok !== true || event.wasWorking !== true) return false;
    const config = manager.get(event.agent);
    if (!config || config.transport !== 'local' || config.side?.collected === true) return false;
    let opening;
    try {
      opening = openingText(event.carried);
    } catch (error) {
      manager._say('warn', `换号以后叫不醒这一窗：读不到开窗那句（${error.code || error.message}）`, { agent: event.agent });
      return false;
    }
    try {
      await manager.sendBackgroundMessage(event.agent, opening.text, {
        showReply: true, caller: 'brain-switch',
        ...(config.side?.parentThread ? { threadName: config.side.parentThread } : {}),
      });
    } catch (error) {
      manager._say('warn', `换号以后叫不醒这一窗（${error.code || error.message}）`, { agent: event.agent });
      return false;
    }
    return opening.file;
  }

  const onDone = event => { void wake(event); };
  const stop = () => manager.off('brain-switch:done', onDone);
  manager.on('brain-switch:done', onDone);
  manager.on('manager:destroy', stop);
  return { wake, stop };
}

module.exports = { createBrainSwitchWake };