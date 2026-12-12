const exportTime = require('./exportTime');
const flattenGrokConversation = require('./flattenGrokConversation');
const isObject = require('./isObject');

module.exports = Object.freeze({
  container: 'conversations',
  matches: (item) => isObject(item.conversation) && Array.isArray(item.responses),
  id: (item) => item.conversation.id,
  title: (item) => item.conversation.title,
  createdAt: (item) => exportTime(item.conversation.create_time),
  updatedAt: (item) => exportTime(item.conversation.modify_time) || exportTime(item.conversation.create_time),
  flatten: flattenGrokConversation,
});
