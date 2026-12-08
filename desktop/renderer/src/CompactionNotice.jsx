import React from 'react';
import Icon from './Icon.jsx';

export default function CompactionNotice({ compaction, messageId }) {
  const { phase, count, tokensBefore, tokensAfter, text: noticeText } = compaction;
  const countText = Number.isSafeInteger(count) && count > 0 ? ` · 本会话第 ${count} 次` : '';
  const sizes = [tokensBefore, tokensAfter].every(value => Number.isFinite(value) && value >= 0)
    ? ` · ${tokensBefore.toLocaleString('en-US')} → ${tokensAfter.toLocaleString('en-US')} tokens` : '';
  const text = noticeText || (phase === 'start' ? '正在压缩上下文…'
    : phase === 'done' ? `上下文已压缩${countText}${sizes}`
      : phase === 'failed' ? '这次压缩未完成。'
        : '连接中断或已切换，暂时无法确认这次压缩的结果。');
  return <p className={`compaction-notice compaction-${phase}`} role="status" data-chat-message-id={messageId}>
    <Icon name="compress" size={12} /><span>{text}</span>
  </p>;
}
