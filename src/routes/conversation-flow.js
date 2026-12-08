'use strict';

const WAITING_LIMIT = 200;

module.exports = function conversationFlow({ manager, db, agentBroadcast, insertDirectMessage, dmMetadata }) {
  const waiting = new Map();
  const addTurn = db.prepare('UPDATE messages SET metadata = ? WHERE id = ? AND metadata = ?');

  manager.on('flow', ({ agent, showInConversation, turnId, awaitsTurn, ...flow }) => {
    if (!showInConversation) return;
    if (flow.turn === false) {
      const metadata = dmMetadata(agent, {
        sender: 'system', type: 'conversation-flow', flow, ...(turnId ? { executionTurnId: turnId } : {}),
      });
      const inserted = insertDirectMessage(agent, 'system', flow.text || '', flow.ts || new Date().toISOString(), metadata);
      if (awaitsTurn && flow.id) {
        if (waiting.size >= WAITING_LIMIT) waiting.delete(waiting.keys().next().value);
        waiting.set(`${agent}\n${flow.id}`, { rowId: Number(inserted.lastInsertRowid), metadata, flow });
      }
    }
    agentBroadcast(agent, { type: 'flow', ...flow, ...(turnId ? { turnId } : {}) });
  });

  manager.on('flow:turn', ({ agent, id, turnId }) => {
    const key = `${agent}\n${id}`;
    const row = waiting.get(key);
    if (!row || !turnId) return;
    waiting.delete(key);
    try {
      const metadata = JSON.stringify({ ...JSON.parse(row.metadata), executionTurnId: turnId });
      if (addTurn.run(metadata, row.rowId, row.metadata).changes !== 1) throw new Error('那一行已经不在、或换成了别的消息');
    } catch (error) {
      manager.emit('log', { agent, kind: 'conversation-flow', message: `没能给 ${id} 记上所属的轮 ${turnId}：${error.message}` });
      return;
    }
    agentBroadcast(agent, { type: 'flow', ...row.flow, turnId });
  });
};
