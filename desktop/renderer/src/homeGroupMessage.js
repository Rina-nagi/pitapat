export function homeMessagePreview(content) {
  const characters = Array.from(content);
  const preview = characters.slice(0, 600).join('').split('\n').slice(0, 6).join('\n');
  return { preview, length: characters.length, folded: preview !== content };
}

export function homeDelivery(message) {
  if (message.delivery === 'failed') return `没发出去：${message.error} · 点一下重发`;
  if (message.delivery === 'unconfirmed-expired') return '没确认送到（家里可能已经收到了，再发可能重复）· 点一下重发';
  if (message.delivery === 'unconfirmed') return '没确认送到';
  return '发送中…';
}
