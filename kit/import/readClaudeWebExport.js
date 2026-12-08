const fs = require('node:fs');
const flattenClaudeWebConversation = require('./flattenClaudeWebConversation');

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;

function topLevelObjectRanges(bytes) {
  const ranges = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (byte === BACKSLASH) escaped = true;
      else if (byte === QUOTE) inString = false;
    } else if (byte === QUOTE) {
      inString = true;
    } else if (byte === OPEN_OBJECT || byte === OPEN_ARRAY) {
      if (depth === 1 && byte === OPEN_OBJECT) start = index;
      depth += 1;
    } else if (byte === CLOSE_OBJECT || byte === CLOSE_ARRAY) {
      depth -= 1;
      if (depth === 1 && byte === CLOSE_OBJECT) ranges.push({ start, end: index + 1 });
    }
  }
  return ranges;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

module.exports = function readClaudeWebExport(fileOrHandle) {
  const bytes = fs.readFileSync(fileOrHandle);
  const conversations = JSON.parse(bytes.toString('utf8'));
  if (!Array.isArray(conversations)) throw new TypeError('Claude web export must be an array');

  const objectRanges = topLevelObjectRanges(bytes);
  const ranges = new Map();
  conversations.filter(isObject).forEach((conversation, index) => {
    if (!ranges.has(conversation.uuid)) ranges.set(conversation.uuid, objectRanges[index]);
  });

  const sorted = [...conversations].sort((left, right) => (
    Date.parse(right.updated_at || 0) - Date.parse(left.updated_at || 0)
  ));
  return {
    total: sorted.length,
    ranges,
    items: sorted.map((conversation) => {
      const messages = flattenClaudeWebConversation(conversation);
      return {
        uuid: conversation.uuid,
        title: conversation.name,
        createdAt: conversation.created_at,
        updatedAt: conversation.updated_at,
        messageCount: Array.isArray(conversation.chat_messages) ? conversation.chat_messages.length : 0,
        estimatedTokens: messages.reduce((total, message) => total + message.estimatedTokens, 0),
      };
    }),
  };
};
