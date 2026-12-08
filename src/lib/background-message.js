'use strict';

function sendBackgroundMessage(manager, id, message, options) {
  const config = manager.get(id);
  if (!config) throw new Error(`unknown agent: ${id}`);
  if (config.transport !== 'local') throw new Error(`agent is not a local window: ${id}`);
  if (!options || typeof options.showReply !== 'boolean') {
    throw new TypeError('showReply must be a boolean');
  }
  const orderRefs = Array.isArray(options.orderRefs) ? options.orderRefs.filter(Boolean) : [];
  const orderRecordIds = Array.isArray(options.orderRecordIds) ? options.orderRecordIds.filter(Boolean) : [];
  const threadName = typeof options.threadName === 'string' ? options.threadName.trim() : '';
  // 壳子叫醒的一轮没有她那句话领头：开头落一行「收到后台消息」带原文，她看得出这一轮是谁叫起来的。
  // 自己有开头的带自己的 delivery（群消息、心跳、盯梢）或 null（她的私聊、递话：开头那行别处落）。
  const delivery = options.delivery === undefined ? 'background' : options.delivery;
  const announceWhenWritten = options.announceWhenWritten === true && !!delivery;
  let composed = null;
  const compose = typeof options.composeMessage === 'function'
    ? () => (composed === null ? (composed = options.composeMessage()) : composed) : null;
  const announce = (localSessionId, turnId) => manager.emit('delivery', {
    agent: id, delivery, ...(delivery === 'background' ? { content: compose ? compose() : message } : {}),
    ...(localSessionId ? { localSessionId } : {}), ...(turnId ? { turnId } : {}),
  });
  let startedTurn = null;
  const onStart = delivery || options.onStart || orderRefs.length || orderRecordIds.length || threadName
    ? (localSessionId, turnId) => {
      options.onStart?.(localSessionId, turnId);
      // 记单：这扇窗接过的单记进会话索引的 orderIds——单号不写成会话标题，同号不重复。
      for (const orderId of [...orderRefs, ...orderRecordIds]) manager.recordOrder(id, orderId);
      if (threadName) manager.nameThread(id, threadName);
      if (announceWhenWritten) startedTurn = [localSessionId, turnId];
      else if (delivery) announce(localSessionId, turnId);
    }
    : null;
  const onPromptWritten = options.onPromptWritten || announceWhenWritten
    ? error => {
      if (!error && startedTurn) announce(...startedTurn);
      options.onPromptWritten?.(id, error);
    }
    : null;
  return manager.runtime(id).send(message, {
    source: 'background',
    showReply: options.showReply,
    ...(options.caller ? { caller: options.caller } : {}),
    ...(options.mainWindowReplyTo ? { mainWindowReplyTo: options.mainWindowReplyTo } : {}),
    ...(options.handoffSkill ? { handoffSkill: options.handoffSkill } : {}),
    ...(options.homeReply ? { homeReply: options.homeReply } : {}),
    ...(onStart ? { onStart } : {}),
    ...(onPromptWritten ? { onPromptWritten } : {}),
    ...(options.onPromptAccepted ? { onPromptAccepted: options.onPromptAccepted } : {}),
    ...(options.freshness ? { freshness: options.freshness } : {}),
    ...(compose ? { composeMessage: compose } : {}),
    ...(options.piBackgroundWake ? { piBackgroundWake: options.piBackgroundWake } : {}),
    ...(options.prepend === true ? { prepend: true } : {}),
    ...(options.sessionChangeToken ? { sessionChangeToken: options.sessionChangeToken } : {}),
    ...(options.resumeTrigger === true ? { resumeTrigger: true } : {}),
  });
}

module.exports = sendBackgroundMessage;
