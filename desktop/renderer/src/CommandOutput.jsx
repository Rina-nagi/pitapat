import React from 'react';

// A shell-instant command's output: monospace, newlines kept, folded past six lines
// (same threshold as FlowEvent's stderr folding) with the first six as the preview.
const PREVIEW_LINES = 6;
export default function CommandOutput({ text = '', command, messageId }) {
  const lines = String(text).split('\n');
  const shellCommand = command?.startsWith('!') ? <pre>! {command.slice(1).trimStart()}</pre> : null;
  if (lines.length <= PREVIEW_LINES) {
    return <div className="command-output" data-command={command || undefined} data-chat-message-id={messageId}>{shellCommand}<pre>{text}</pre></div>;
  }
  return <details className="command-output command-output-collapsible" data-command={command || undefined} data-chat-message-id={messageId}>
    <summary>
      {shellCommand}
      <pre className="command-output-preview">{lines.slice(0, PREVIEW_LINES).join('\n')}</pre>
      <span className="command-output-more">还有 {lines.length - PREVIEW_LINES} 行 · 点开看全文</span>
      <span className="command-output-less">收起来</span>
    </summary>
    <pre className="command-output-full">{text}</pre>
  </details>;
}
