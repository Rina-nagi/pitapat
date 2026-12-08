const estimateMessageTokens = require('./estimateMessageTokens');
const toolSentence = require('./toolSentence');

function timestamp(value, defaultTimestamp) {
  const parsed = new Date(value || defaultTimestamp);
  return Number.isNaN(parsed.getTime()) ? defaultTimestamp : parsed.toISOString();
}

function pairResults(blocks) {
  const pairs = new Map();
  const claimed = new Set();
  for (const [index, block] of blocks.entries()) {
    if (block.type !== 'tool_use') continue;
    const found = blocks.findIndex((candidate, position) => (
      position > index && candidate.type === 'tool_result' && !claimed.has(position)
    ));
    if (found < 0) continue;
    claimed.add(found);
    pairs.set(index, blocks[found]);
  }
  return { pairs, claimed };
}

function blocksToParts(blocks) {
  const { pairs, claimed } = pairResults(blocks);
  const parts = [];
  for (const [index, block] of blocks.entries()) {
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    if (block.type === 'tool_use') {
      const result = pairs.get(index);
      parts.push(toolSentence({
        name: block.name, input: block.input, output: result?.content, isError: result?.is_error,
      }));
    }
    if (block.type === 'tool_result' && !claimed.has(index)) {
      parts.push(toolSentence({ output: block.content, isError: block.is_error }));
    }
  }
  return parts;
}

module.exports = function flattenClaudeWebConversation(conversation) {
  if (!conversation || typeof conversation !== 'object') throw new TypeError('conversation must be an object');

  const defaultTimestamp = new Date().toISOString();
  const normalized = [];
  for (const source of conversation.chat_messages || []) {
    const role = source.sender === 'human' || source.sender === 'user'
      ? 'user'
      : source.sender === 'assistant' ? 'assistant' : null;
    if (!role) continue;

    const parts = blocksToParts(Array.isArray(source.content) ? source.content : []);
    if (role === 'user') {
      for (const attachment of source.attachments || []) {
        if (typeof attachment.extracted_content === 'string' && attachment.extracted_content.length > 0) {
          parts.push(`[attachment: ${attachment.file_name || 'unnamed'}]\n${attachment.extracted_content}`);
        }
      }
      for (const file of source.files || []) {
        if (file.file_name) parts.push(`[file not included in export: ${file.file_name}]`);
      }
    }

    const text = parts.filter((part) => part.length > 0).join('\n\n');
    if (!text) continue;
    const current = { role, text, timestamp: timestamp(source.created_at, defaultTimestamp) };
    const previous = normalized[normalized.length - 1];
    if (previous && previous.role === role) previous.text += `\n\n${text}`;
    else normalized.push(current);
  }
  return normalized.map((message) => ({
    ...message,
    estimatedTokens: estimateMessageTokens(message.text),
  }));
};
