import { fromHistory } from './messages.js';
import { arrivalMark } from './arrivalOrder.js';

// A row the feed pushed is the same row a history read returns later, so identity is the row id
// (or, for this device's own optimistic sentence, the client message id). The saved key is not
// identity: two rows of the same millisecond and the same text share it.
export function mergeStoredMessage(room, row, now = arrivalMark()) {
  if (!row || typeof row.content !== 'string') return room;
  const incoming = { ...fromHistory(row, undefined), arrivedAt: now };
  const same = message => incoming.rowId != null && message.rowId != null ? message.rowId === incoming.rowId
    : Boolean(incoming.clientMessageId && message.clientMessageId && message.clientMessageId === incoming.clientMessageId);
  const at = room.messages.findIndex(same);
  if (at < 0) {
    const taken = incoming.rowId != null && room.messages.some(message => message.id === incoming.id);
    return { ...room, messages: [...room.messages, taken ? { ...incoming, id: `row:${incoming.rowId}` } : incoming] };
  }
  return { ...room, messages: room.messages.map((message, index) => index === at
    ? { ...message, ...incoming, id: message.id } : message) };
}