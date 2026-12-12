const flattenChatGptConversation = require('./flattenChatGptConversation');
const isObject = require('./isObject');
const unixSecondsTime = require('./unixSecondsTime');

module.exports = Object.freeze({
  container: null,
  matches: (conversation) => isObject(conversation.mapping),
  id: (conversation) => (typeof conversation.id === 'string' ? conversation.id : conversation.conversation_id),
  title: (conversation) => conversation.title,
  createdAt: (conversation) => unixSecondsTime(conversation.create_time),
  updatedAt: (conversation) => unixSecondsTime(conversation.update_time),
  flatten: flattenChatGptConversation,
});
