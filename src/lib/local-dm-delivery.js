// 本机私聊那一整路的送信：user 行落库 → 插话或排一轮 → 答复落库。
// 「这一轮开头那句没被收下」的结果到这里收尾：库里那句标现有的 undelivered
// （重开窗口时界面从库里认它），再广播给界面当场换标签、把原话放回输入框
// 等她按回车重发——⛔ 不自动重发：按停也可能是想撤回刚发的那句。

const { once } = require('node:events');
const roundBoundary = require('./round-boundary');
const { createSay } = require('./logbook');

module.exports = function createLocalDmDelivery({
  manager, insertDirectMessage, setMessageMetadata, dmMetadata, lifetick, postAgentReply, agentBroadcast, memoryRecall,
  externalMemory, companionActive,
}) {
  const sayBoundary = createSay({ logbook: manager.deps?.logbook || null, kind: 'retract-boundary' });
  const underway = new Map();
  const awaitingDelivery = new Map();
  const dispatched = Promise.resolve();
  let messageStillHere;

  function pendingMessage(id, rowId, timestamp, message) {
    messageStillHere ??= manager.deps.store.db.prepare(`SELECT id FROM messages
      WHERE id = ? AND channel = ? AND role = 'user' AND ts = ? AND content = ?`);
    return messageStillHere.get(rowId, `dm-${id}`, timestamp, message);
  }

  function dispatch(rt, id, rowId, timestamp, message, preparation, signal, send) {
    const prior = awaitingDelivery.get(id);
    if (!prior && !preparation) {
      const work = send();
      work.dispatched = dispatched;
      return work;
    }
    const receipt = (prior || dispatched).then(async () => {
      const prepared = preparation && await preparation;
      while (rt.retractionActive()) await once(rt, 'session-change:end');
      if (signal?.aborted || !pendingMessage(id, rowId, timestamp, message)) return null;
      // Do not let the receipt adopt the conversation's promise: the next delivery only waits for this call.
      return { work: send(prepared) };
    });
    const work = receipt.then(sent => sent ? sent.work : { text: '', retracted: true });
    work.dispatched = receipt.then(sent => { work.interjected = !!sent?.work.interjected; }, () => {});
    const tail = work.dispatched;
    awaitingDelivery.set(id, tail);
    tail.then(() => { if (awaitingDelivery.get(id) === tail) awaitingDelivery.delete(id); });
    return work;
  }
  const remember = (id, user, turnId) => underway.set(Number(user.lastInsertRowid), { id, turnId });
  const earlier = (id, user) => {
    const preceding = new Map([...underway].filter(([, item]) => item.id === id)
      .map(([messageId, item]) => [messageId, item.turnId]));
    for (const row of manager.deps.store.msg.after.all(`dm-${id}`, Number(user.lastInsertRowid))) {
      if (row.role !== 'user') continue;
      const data = JSON.parse(row.metadata || '{}');
      if (data.executionTurnId && data.interjection !== 'requeued') preceding.set(row.id, data.executionTurnId);
    }
    return [...preceding].map(([messageId, turnId]) => ({ messageId, turnId }));
  };
  function enqueueLocalDirectMessage(
    id, message, metadata, runnerMessage = message, attachments = [], timestamp = new Date().toISOString(),
    clientMessageId, resumeTrigger = false,
  ) {
    const rt = manager.runtime(id);
    const messageMetadata = clientMessageId ? { ...metadata, clientMessageId } : metadata;
    let inputAccepted = false;
    let executionSession = null;
    let executionTurnId = null;
    let interjectionStatus = null;
    let boundary = null;
    const user = insertDirectMessage(
      id, 'user', message, timestamp, dmMetadata(id, { ...messageMetadata, inputAccepted }, null),
    );
    if (!companionActive?.handles(id)) lifetick?.humanMessage(id);
    const persistMetadata = (session) => {
      executionSession = session;
      const serialized = dmMetadata(id, {
        ...messageMetadata, inputAccepted,
        ...(executionTurnId ? { executionTurnId } : {}),
        ...(boundary ? { retractBoundary: boundary } : {}),
        ...(interjectionStatus ? { interjection: interjectionStatus } : {}),
      }, session);
      const updated = setMessageMetadata.run(serialized, user.lastInsertRowid);
      if (updated.changes !== 1) {
        throw new Error('direct-message session ownership was not persisted');
      }
      agentBroadcast(id, {
        type: 'message:stored',
        message: { id: Number(user.lastInsertRowid), role: 'user', content: message, ts: timestamp, metadata: serialized },
      });
    };
    const options = {
      source: 'dm', messageRowId: Number(user.lastInsertRowid), ...(clientMessageId ? { clientMessageId } : {}),
      caller: metadata && metadata.source === 'telegram' ? 'dm:telegram' : 'dm',
      ...(attachments.length ? { attachments } : {}),
      ...(resumeTrigger ? { resumeTrigger: true } : {}),
      onPromptAccepted(session) { inputAccepted = true; persistMetadata(session); },
      onStart(session, turnId, startedAt) {
        executionTurnId = turnId;
        if (!interjectionStatus && metadata?.source !== 'telegram' && rt.cfg?.transport === 'local') {
          try {
            boundary = roundBoundary.capture(rt);
            if (boundary && turnId) {
              boundary.turnId = turnId;
              boundary.startedAt = startedAt;
              boundary.startedAfterMessageId = manager.deps.store.msg.latestId.get(`dm-${id}`).id;
              boundary.queuedMessageIds = rt.queuedDirectMessageIds();
              boundary.preceding = earlier(id, user);
            }
          } catch (error) {
            boundary = null;
            const code = ['session_missing', 'session_denied'].includes(error.code) ? error.code : 'session_unrecognized';
            sayBoundary('warn', `window=${id} messageId=${user.lastInsertRowid} code=${code}`);
          }
        }
        remember(id, user, turnId);
        persistMetadata(session);
      },
      onInterjectionStart(session, turnId) {
        executionTurnId = turnId;
        remember(id, user, turnId);
        interjectionStatus = 'pending';
        persistMetadata(session);
      },
      onInterjectionStatus(status, session, _followup, turnId) {
        if (status === 'requeued') underway.delete(Number(user.lastInsertRowid));
        if (status === 'delivered') inputAccepted = true;
        if (status === 'delivered' && turnId) { executionTurnId = turnId; remember(id, user, turnId); }
        interjectionStatus = status;
        persistMetadata(session);
      },
    };
    const recall = { runtime: rt, caller: options.caller, message,
      messageId: options.messageRowId, messageAt: timestamp };
    // 外部记忆库的两份文件到了就关门内召回；写名册当场换 rt.cfg，下面 prepare 读到的就是关着的。
    externalMemory?.connect?.(rt);
    const preparation = memoryRecall?.prepare?.(recall);
    const activation = companionActive?.prepare(id, preparation,
      () => pendingMessage(id, options.messageRowId, timestamp, message), { messageRowId: options.messageRowId });
    const work = dispatch(rt, id, options.messageRowId, timestamp, message, activation?.ready || preparation, activation?.signal, (prepared) => {
      const prefix = memoryRecall?.prefix(recall, prepared);
      const delivery = prefix ? prefix + runnerMessage : runnerMessage;
      if (prefix) options.originalMessage = message;
      const interjection = rt.interject(delivery, options);
      const execution = interjection || rt.send(delivery, options);
      const work = execution.then((result) => {
        if (rt.retractingTurn?.(executionTurnId)) return result;
        const text = (result && result.text) || '';
        const replyAttachments = result?.attachments || [];
        // 这一轮开头那句没等到 Claude Code 的回显就被按停收尾：库里那句标现有的
        // 「没递到」，界面那条当场换标签、原话放回框里等她重发，⛔ 不自动重发。
        if (result?.openerUndelivered && options.caller === 'dm') {
          interjectionStatus = 'undelivered';
          persistMetadata(result.localSessionId);
          agentBroadcast(id, {
            type: 'interjection', status: 'undelivered', clientMessageId, text: message,
          });
        }
        if (text || replyAttachments.length || result?.turn) {
          postAgentReply(
            id, text, result.localSessionId, !!result?.partial, replyAttachments,
            result?.turn, !!result?.partial,
            metadata && metadata.source === 'telegram' ? 'dm:telegram' : 'dm',
          );
        }
        return result;
      }).catch((error) => {
        if (rt.retractingTurn?.(executionTurnId)) throw error;
        if (error?.turn) {
          postAgentReply(
            id, typeof error.text === 'string' ? error.text : '',
            error.localSessionId ?? executionSession, true, error.attachments || [], error.turn, true,
            metadata && metadata.source === 'telegram' ? 'dm:telegram' : 'dm',
          );
        }
        throw error;
      }).finally(() => underway.delete(Number(user.lastInsertRowid)));
      work.interjected = !!interjection;
      return work;
    });
    activation?.releaseAfter(work.dispatched);
    return work;
  }

  function enqueueLocalCommand(id, command, name, timestamp = new Date().toISOString(), clientMessageId) {
    const rt = manager.runtime(id);
    let inputAccepted = false;
    const metadata = {
      dm: true, type: 'command', command: name,
      ...(clientMessageId ? { clientMessageId } : {}),
    };
    let executionSession = null;
    let executionTurnId = null;
    let interjectionStatus = null;
    const user = insertDirectMessage(
      id, 'user', command, timestamp, dmMetadata(id, { ...metadata, inputAccepted }, null),
    );
    if (!companionActive?.handles(id)) lifetick?.humanMessage(id);
    const persistMetadata = (session) => {
      executionSession = session;
      const serialized = dmMetadata(id, {
        ...metadata, inputAccepted,
        ...(executionTurnId ? { executionTurnId } : {}),
        ...(interjectionStatus ? { interjection: interjectionStatus } : {}),
      }, session);
      const updated = setMessageMetadata.run(serialized, user.lastInsertRowid);
      if (updated.changes !== 1) {
        throw new Error('command session ownership was not persisted');
      }
      agentBroadcast(id, {
        type: 'message:stored',
        message: { id: Number(user.lastInsertRowid), role: 'user', content: command, ts: timestamp, metadata: serialized },
      });
    };
    const options = {
      source: 'dm', caller: 'dm:command', command: name, verbatim: true, messageRowId: Number(user.lastInsertRowid),
      ...(clientMessageId ? { clientMessageId } : {}),
      onPromptAccepted(session) { inputAccepted = true; persistMetadata(session); },
      onStart(session, turnId) { executionTurnId = turnId; remember(id, user, turnId); persistMetadata(session); },
      onInterjectionStart(session, turnId) {
        executionTurnId = turnId;
        remember(id, user, turnId);
        interjectionStatus = 'pending';
        persistMetadata(session);
      },
      onInterjectionStatus(status, session, _followup, turnId) {
        if (status === 'requeued') underway.delete(Number(user.lastInsertRowid));
        if (status === 'delivered') inputAccepted = true;
        if (status === 'delivered' && turnId) { executionTurnId = turnId; remember(id, user, turnId); }
        interjectionStatus = status;
        persistMetadata(session);
      },
    };
    const activation = companionActive?.prepare(id, null,
      () => pendingMessage(id, options.messageRowId, timestamp, command), { messageRowId: options.messageRowId });
    const work = dispatch(rt, id, options.messageRowId, timestamp, command, activation?.ready, activation?.signal, () => {
      const interjection = rt.interject(command, options);
      const execution = interjection || rt.send(command, options);
      const work = execution.then((result) => {
        if (rt.retractingTurn?.(executionTurnId)) return result;
        if (result?.commandOutput) {
          const output = result.commandOutput;
          const ts = new Date().toISOString();
          insertDirectMessage(
            id, 'system', output.text, ts,
            dmMetadata(id, {
              sender: 'system', type: 'command-output', command: output.command,
              ...(executionTurnId ? { executionTurnId } : {}),
            }, result.localSessionId),
          );
          agentBroadcast(id, {
            type: 'command-output', command: output.command, text: output.text, ts,
          });
        } else {
          const text = (result && result.text) || '';
          const replyAttachments = result?.attachments || [];
          if (text || replyAttachments.length || result?.turn) {
            postAgentReply(
              id, text, result.localSessionId, !!result?.partial, replyAttachments,
              result?.turn, !!result?.partial, 'dm:command',
            );
          }
        }
        return result;
      }).catch((error) => {
        if (rt.retractingTurn?.(executionTurnId)) throw error;
        if (error?.turn) {
          postAgentReply(
            id, typeof error.text === 'string' ? error.text : '',
            error.localSessionId ?? executionSession, true, error.attachments || [], error.turn, true,
            'dm:command',
          );
        }
        throw error;
      }).finally(() => underway.delete(Number(user.lastInsertRowid)));
      work.interjected = !!interjection;
      return work;
    });
    activation?.releaseAfter(work.dispatched);
    return work;
  }

  function coverage(id) {
    const row = manager.deps.store.db.prepare(`SELECT id FROM messages WHERE channel = ? AND role = 'user'
      AND json_extract(metadata, '$.inputAccepted') = 1
      ORDER BY id DESC LIMIT 1`).get(`dm-${id}`);
    return { sinceId: row?.id ?? 0 };
  }

  return { enqueueMessage: enqueueLocalDirectMessage, enqueueCommand: enqueueLocalCommand, coverage };
};
