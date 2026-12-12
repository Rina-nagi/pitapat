const flattenClaudeWebConversation = require('./flattenClaudeWebConversation');

module.exports = Object.freeze({
  container: null,
  matches: (conversation) => Array.isArray(conversation.chat_messages),
  id: (conversation) => conversation.uuid,
  title: (conversation) => conversation.name,
  createdAt: (conversation) => conversation.created_at,
  updatedAt: (conversation) => conversation.updated_at,
  flatten: flattenClaudeWebConversation,
});
