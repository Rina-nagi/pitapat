'use strict';

const MAX_CONTENT_CHARACTERS = require('./maxContentCharacters');
const conversationScope = require('./conversationScope');
const INCLUDED_ASSISTANT_CALLERS = new Map([
  ['dm', 'App'],
  ['dm:telegram', 'TG'],
  ['dm:post', 'App'],
  ['self-wake', 'App'],
  ['heartbeat', '心跳'],
  ['heartbeat:bridge', '心跳'],
]);

function metadataOf(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function attachmentText(content, attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return content;
  const names = attachments.map((attachment) => (
    attachment && typeof attachment.name === 'string' && attachment.name
      ? attachment.name
      : '未命名附件'
  ));
  const summary = `附件 ${names.length} 个：${names.join('、')}`;
  return content ? `${content}\n${summary}` : summary;
}

function limitedContent(value, attachments) {
  const content = attachmentText(typeof value === 'string' ? value : String(value || ''), attachments);
  const characters = Array.from(content);
  if (characters.length <= MAX_CONTENT_CHARACTERS) return { content, truncated: false };
  return {
    content: characters.slice(0, MAX_CONTENT_CHARACTERS).join(''),
    truncated: true,
  };
}

function archiveMessage(row, window) {
  const scope = conversationScope(window);
  if (!row || !scope) {
    return { entry: null, reason: 'no_workspace' };
  }
  const metadata = metadataOf(row.metadata);
  let source;
  if (row.role === 'user') {
    source = metadata.source === 'telegram' ? 'TG' : 'App';
  } else if (row.role === 'assistant') {
    source = INCLUDED_ASSISTANT_CALLERS.get(metadata.caller);
    if (!source) {
      return {
        entry: null,
        reason: typeof metadata.caller === 'string' ? 'excluded' : 'unknown_source',
      };
    }
  } else {
    return { entry: null, reason: 'excluded' };
  }

  const text = limitedContent(row.content, metadata.attachments);
  const entry = {
    messageId: Number(row.id),
    at: row.ts,
    speaker: row.role === 'user' ? '她' : window.displayName,
    windowId: window.id,
    source,
    content: text.content,
    localSessionId: typeof metadata.localSessionId === 'string' && metadata.localSessionId ? metadata.localSessionId : null,
  };
  if (row.role === 'assistant') {
    entry.brain = window.runner;
    entry.model = window.runner === 'pi' ? window.pi?.model || null : window.model || null;
  }
  if (text.truncated || metadata.conversationArchive?.truncated === true) entry.truncated = true;
  return { entry, workspaceId: scope.workspaceId, ...(window.bridged ? { device: window.bridgedDevice } : {}), reason: null };
}

module.exports = archiveMessage;
