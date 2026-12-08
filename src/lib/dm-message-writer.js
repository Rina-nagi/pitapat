'use strict';

const RoundBoundaryRecorder = require('./RoundBoundaryRecorder');

function createDmMessageWriter({ store, manager, conversationArchive, agentBroadcast, dmMetadata }) {
  const boundaries = new RoundBoundaryRecorder({ manager, store });
  function insertDirectMessage(id, role, content, timestamp, metadata = {}) {
    const serialized = boundaries.decorate(id, typeof metadata === 'string' ? metadata : dmMetadata(id, metadata));
    const relay = manager.deps?.getHomeBridge?.()?.config?.kind !== 'mousecrew' ? manager.deps?.identity?.relay : null;
    let transfer;
    const inserted = store.transaction(() => {
      const row = store.msg.insert.run(`dm-${id}`, role, content, timestamp, serialized);
      conversationArchive.record({
        id: Number(row.lastInsertRowid), channel: `dm-${id}`, role, content, ts: timestamp, metadata: serialized,
      }, manager.get(id));
      if (role === 'user') transfer = relay?.claim(manager.get(id));
      return row;
    })();
    relay?.notify(transfer);
    boundaries.written(id, serialized);
    if (role === 'user') agentBroadcast(id, {
      type: 'message:stored',
      message: { id: Number(inserted.lastInsertRowid), role, content, ts: timestamp, metadata: serialized },
    });
    return inserted;
  }
  return insertDirectMessage;
}

module.exports = { createDmMessageWriter };
