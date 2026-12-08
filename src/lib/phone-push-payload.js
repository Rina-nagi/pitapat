const BODIES = Object.freeze({ reply: '回你了', approval: '等你确认', login: '需要重新登录', report: '有新通知', order_review: '有工单等你验收', ask: '待拍板' });
const ATTACHMENT_BODY = '发来了附件';
const MAX_REPLY_LENGTH = 80;

function cleanReplyText(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/```[\s\S]*?```/g, '[代码]')
    .replace(/^[ \t]*(?:#{1,6}(?=[ \t]|$)|[-*>](?=[ \t])|\d+\.(?=[ \t]))[ \t]*/gm, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function replyCharacters(text) {
  if (typeof Intl.Segmenter === 'function') {
    return [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)]
      .map(({ segment }) => segment);
  }
  return Array.from(text);
}

function truncateReply(text) {
  const characters = replyCharacters(text);
  return characters.length > MAX_REPLY_LENGTH
    ? `${characters.slice(0, MAX_REPLY_LENGTH - 1).join('')}…`
    : text;
}

function replyBody(text, attachments) {
  const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
  if (typeof text === 'string' && text.trim()) {
    const cleaned = cleanReplyText(text);
    return truncateReply(cleaned || BODIES.reply);
  }
  return hasAttachments ? ATTACHMENT_BODY : BODIES.reply;
}

function pushPayload(kind, windowId, displayName, text, attachments, notificationId) {
  return {
    kind,
    ...(kind === 'order_review' ? { orderId: String(windowId) } : kind === 'ask' ? { askId: String(windowId) } : { windowId: String(windowId) }),
    title: displayName,
    body: kind === 'reply' ? replyBody(text, attachments)
      : kind === 'login' ? `${displayName} ${BODIES.login}`
        : ['report', 'order_review', 'ask'].includes(kind) ? String(text) : BODIES[kind],
    ...(['report', 'order_review'].includes(kind) ? { notificationId } : {}),
  };
}

module.exports = { BODIES, pushPayload };
