'use strict';

function piReply(eventName, result, toolResult) {
  const block = result.decision === 'block';
  if (eventName === 'PreToolUse') return block ? { block: true, reason: result.reason } : undefined;
  if (eventName === 'UserPromptSubmit') return block ? { action: 'handled' } : undefined;
  if (eventName === 'Stop') {
    return block ? { entries: [{ type: 'custom_message', customType: 'mousecrew-hook', content: result.reason, display: true }], continue: true } : undefined;
  }
  if (eventName === 'PostToolUse') {
    const text = [block ? result.reason : '', result.context].filter(Boolean).join('\n');
    return text ? { content: [...toolResult.content, { type: 'text', text }],
      ...(toolResult.structuredContent === undefined ? {} : { structuredContent: toolResult.structuredContent }) } : undefined;
  }
  if (eventName === 'SessionStart' && result.context) {
    return { message: { customType: 'mousecrew-hook', content: result.context, display: false } };
  }
  return undefined;
}

module.exports = piReply;
