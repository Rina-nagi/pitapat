import { emptyRoom, sameRoundIds } from './roomEvents.js';
import { turnRunning } from './windowStatus.js';

async function checkRound({ client, writes, lifecycle, roomWrite }, id, messageId) {
  const key = client.key('round', id);
  writes.set(key, {});
  roomWrite(id, room => ({ ...room, roundPending: true }));
  try { return await lifecycle.current?.checkRound(id, messageId); }
  finally {
    writes.delete(key);
    roomWrite(id, room => ({ ...room, roundPending: false }));
  }
}

export async function changeCrewRound(context, id, action, messageId) {
  const { client, writes, lifecycle, rooms, roomWrite, setNotice, setRestoredDrafts } = context;
  const key = client.key('round', id);
  if (writes.has(key)) return false;
  if (action === 'check') return checkRound(context, id, messageId);
  const held = lifecycle.current?.room(id) || rooms[id] || emptyRoom(id);
  const originals = held.messages || [];
  const removal = { messages: originals, rounds: held.rounds || [],
    unrecorded: new Set(originals.filter(message => !message.savedKey && !message.localOnly).map(message => message.id)) };
  const stream = lifecycle.current?.roundStream(id);
  const write = { stream, echo: Boolean(stream), messageId, messageIds: null, eventIds: null, removal,
    unrecorded: removal.unrecorded, collecting: Boolean(stream) && (Boolean(held.active) || turnRunning(held.state)) };
  writes.set(key, write);
  roomWrite(id, room => ({ ...room, roundPending: true }));
  try {
    const result = await client.api(`/api/agent/${encodeURIComponent(id)}/rounds/${action}`, { method: 'POST', body: { messageId } });
    write.messageIds = result.removed.messageIds;
    if (write.eventIds && !sameRoundIds(write.eventIds, write.messageIds)) lifecycle.current?.removeRounds(id, write.eventIds, null);
    lifecycle.current?.removeRounds(id, write.messageIds, removal);
    if (action === 'retract' && held.rounds?.find(round => round.messageId === messageId)?.directMessage !== false) setRestoredDrafts(current => [...current, {
      agent: id, text: result.text, attachments: result.attachments, retracted: true,
    }]);
    return true;
  } catch (error) {
    setNotice(error.message);
    lifecycle.current?.loadHistory(id); lifecycle.current?.loadRounds(id);
    return false;
  } finally {
    writes.delete(key);
    roomWrite(id, room => ({ ...room, roundPending: false }));
  }
}
