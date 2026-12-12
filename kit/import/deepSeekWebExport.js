const exportTime = require('./exportTime');
const flattenDeepSeekConversation = require('./flattenDeepSeekConversation');
const isObject = require('./isObject');

function hasFragments(mapping) {
  return Object.values(mapping).some((node) => isObject(node) && isObject(node.message)
    && Array.isArray(node.message.fragments));
}

module.exports = Object.freeze({
  container: null,
  matches: (conversation) => isObject(conversation.mapping)
    && (typeof conversation.inserted_at === 'string' || hasFragments(conversation.mapping)),
  id: (conversation) => conversation.id,
  title: (conversation) => conversation.title,
  createdAt: (conversation) => exportTime(conversation.inserted_at),
  updatedAt: (conversation) => exportTime(conversation.updated_at) || exportTime(conversation.inserted_at),
  flatten: flattenDeepSeekConversation,
});
