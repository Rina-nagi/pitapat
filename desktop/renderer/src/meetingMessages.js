import { groupHistoryMessages } from './groupMessages.js';
import { avatarFor } from './avatars.js';
import { meetingMemberName } from './meetingRoomView.js';

export const MEETING_SKIP_REPLY = '没有补充';

export function meetingMessages(rows, roster, avatars, profile) {
  return rows.flatMap(row => {
    const message = groupHistoryMessages([row])[0];
    if (!message) return [];
    let meta = row.metadata;
    try { if (typeof meta === 'string') meta = JSON.parse(meta); } catch { meta = null; }
    const sender = meta?.sender;
    const base = { ...message, id: row.id ?? message.id, windowId: sender, error: message.role === 'system' && !!meta?.error };
    if (message.role === 'system') return [base];
    if (message.role === 'user') return [{ ...base, name: profile.name, avatar: profile.avatar || avatarFor(null, 'user') }];
    const name = roster[sender]?.displayName || meta?.displayName || meetingMemberName(sender, roster);
    return [{ ...base, name, avatar: avatars[sender] || avatarFor(sender, 'assistant', name) }];
  });
}

export function foldMeetingMessages(messages) {
  const rows = [];
  for (let i = 0; i < messages.length;) {
    const start = i;
    while (i < messages.length && messages[i].role === 'assistant' && messages[i].text === MEETING_SKIP_REPLY) i++;
    if (i - start > 1) rows.push({ id: `skip:${messages[start].id}`, skipped: messages.slice(start, i) });
    else { rows.push(messages[start]); i = start + 1; }
  }
  return rows;
}
