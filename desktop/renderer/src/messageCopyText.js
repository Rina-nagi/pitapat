export default function messageCopyText(message) {
  if (typeof message.content === 'string') return !message.system && message.content.trim() ? message.content : null;
  if (message.backgroundTask || message.flow || message.washHint || message.washResult || message.compaction || message.separator || message.delivery || message.command || message.commandOutput || message.orderCard || message.meetingRequest) return null;
  const text = message.turn ? message.turn.items.filter(item => item.type === 'text' && typeof item.text === 'string' && item.text.trim()).map(item => item.text).join('\n\n')
      : message.text;
  return typeof text === 'string' && text.trim() ? text : null;
}
