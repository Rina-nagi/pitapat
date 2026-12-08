import { historyMessages } from './messages.js';
import { avatarFor } from './avatars.js';

// Only the server's explicit metadata identifies a card. JSON in a person's text
// remains ordinary text; it must never turn into a work order by resemblance.
export function groupHistoryMessages(rows) {
  const messages = historyMessages(rows, '工单群');
  return messages.flatMap((message, index) => {
    const row = rows[index];
    let meta;
    try { meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata; } catch { /* legacy text */ }
    meta = meta && typeof meta === 'object' ? meta : {};
    if (meta.type === 'order_card') {
      let card;
      try { card = JSON.parse(row.content); } catch { /* retain an explicit failure row */ }
      if (card?.type !== 'order_card' || typeof card.order_id !== 'string' || !card.order_id.trim() || typeof card.title !== 'string' || typeof card.to_status !== 'string') {
        return [{ ...message, role: 'system', name: '工单通知', text: '这条工单消息暂时无法显示。' }];
      }
      const optional = key => typeof card[key] === 'string' ? card[key] : null;
      return [{ ...message, role: 'system', name: '工单通知', text: '', orderCard: {
        id: card.order_id, title: card.title, status: card.to_status,
        fromStatus: optional('from_status'), actor: optional('actor'), assignee: optional('assignee'), comment: optional('comment'),
      } }];
    }
    if ((meta.type && meta.type !== 'message') || !['user', 'assistant', 'system'].includes(row.role) || (!message.text.trim() && !message.attachments?.length)) return [];
    // System notices use role=user too. They must not appear as the human's words.
    const system = meta.sender === 'system';
    const name = system ? '系统' : row.role === 'user' ? '你' : meta.displayName || meta.sender || message.name;
    return [{ ...message, role: system ? 'system' : message.role, name, avatar: avatarFor(meta.sender, system ? 'system' : message.role, name) }];
  });
}

export function groupRowMessages(rows) {
  const saved = historyMessages(rows, '工单群');
  const senders = new Map(saved.map((message, index) => {
    let meta = rows[index].metadata;
    try { if (typeof meta === 'string') meta = JSON.parse(meta); } catch { meta = null; }
    return [message.savedKey, meta?.sender];
  }));
  const rowIds = new Map(saved.map((message, index) => [message.savedKey, rows[index].id]));
  return groupHistoryMessages(rows).map(message => ({ ...message, windowId: senders.get(message.savedKey), rowId: rowIds.get(message.savedKey) }));
}

export function visibleGroupMessages(messages) {
  return messages.filter(message => message.orderCard || (!message.separator && ['user', 'assistant', 'system'].includes(message.role) && (message.text?.trim() || message.attachments?.length)));
}
