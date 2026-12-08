import { sideWindowFor } from './sideWindows.js';
import messageCopyText from './messageCopyText.js';

const replyPhases = new Set(['started', 'done', 'failed']);
const replyRowPrefix = 'main-window-reply:';
const letterPhases = new Set(['received', 'answer', 'closed']);

export default function mainWindowFlow(messages, { agents = {}, sides }) {
  const replies = new Map();
  for (const message of messages) {
    const relation = message.flow?.mainWindowMessage;
    if (!relation?.id || !replyPhases.has(relation.phase)) continue;
    const reply = replies.get(relation.id);
    if (!reply) replies.set(relation.id, { anchor: message, flow: message.flow });
    else if (relation.phase !== 'started') reply.flow = message.flow;
  }
  const present = flow => {
    const { phase, side, main } = flow.mainWindowMessage;
    const peer = phase === 'answer' ? main : side;
    const sideWindow = sideWindowFor(sides, peer);
    const peerName = peer == null ? null : agents[peer]?.displayName || sideWindow?.displayName;
    const text = phase === 'unconfirmed' && peerName ? `回复副窗「${peerName}」` : flow.text;
    return { ...flow, text, mainWindowPresentation: { peerName } };
  };
  const byTurn = new Map();
  for (const reply of replies.values()) {
    reply.turnId = reply.flow.mainWindowMessage.mainTurnId || reply.anchor.flow.mainWindowMessage.mainTurnId;
    if (reply.turnId) byTurn.set(reply.turnId, reply);
  }
  const assistantTurnId = message => message.role === 'assistant' ? message.turnId || message.turn?.id : null;
  const relayOwner = message => message.role === 'assistant' ? message.turn?.mainWindowReplyTo : null;
  const anchored = new Set(messages.filter(message => !relayOwner(message)).map(assistantTurnId).filter(Boolean));
  const anchoredRelays = new Set(messages.map(message => relayOwner(message)?.id).filter(Boolean));
  return messages.flatMap(message => {
    const relation = message.flow?.mainWindowMessage;
    const reply = replyPhases.has(relation?.phase) && replies.get(relation.id);
    if (reply) {
      if (reply.anchor !== message || anchoredRelays.has(relation.id) || anchored.has(reply.turnId)) return [];
      const id = `${replyRowPrefix}${relation.id}`;
      const flow = present(reply.flow);
      const started = flow.mainWindowMessage.phase === 'started';
      return reply.turnId
        ? [{ id, role: 'assistant', date: message.date, text: '', phase: started ? 'streaming' : 'done', mainWindowReply: flow,
          ...(started ? { turn: { id: reply.turnId, startedAt: message.date, items: [] } } : {}) }]
        : [{ ...message, id, flow }];
    }
    if (letterPhases.has(relation?.phase)) return [{ ...message, flow: present(message.flow) }];
    const turnId = assistantTurnId(message);
    const owner = relayOwner(message);
    const ownReply = owner ? replies.get(owner.id) : byTurn.get(turnId);
    if (!ownReply && !owner && !message.legacyMainWindowReply) return [message];
    const flow = present(ownReply?.flow || {
      text: '回复副窗', mainWindowMessage: { ...owner, mainTurnId: turnId,
        phase: message.phase === 'streaming' ? 'started' : 'unconfirmed' },
    });
    const answer = flow.mainWindowMessage.answer || messageCopyText(message);
    // Only this identified relay turn feeds the folded reply; the raw room stays unchanged.
    return [{ ...message, text: '', mainWindowReply: {
      ...flow, mainWindowMessage: { ...flow.mainWindowMessage, answer },
    }, ...(message.turn ? { turn: { ...message.turn, items: message.turn.items.filter(item => item.type !== 'text') } } : {}) }];
  });
}

export function liveRoundMessage(messages, active) {
  if (active != null) return messages.findLast(message => (message.timelineSegment?.sourceId || message.id) === active);
  return messages.findLast(message => message.id.startsWith(replyRowPrefix) && message.phase === 'streaming');
}
