const contentText = require('./contentText');
const exportTime = require('./exportTime');
const isObject = require('./isObject');
const joinTurns = require('./joinTurns');
const mappingNode = require('./mappingNode');
const mappingPathTo = require('./mappingPathTo');

const SHOWN_FRAGMENTS = new Set(['REQUEST', 'RESPONSE', 'TEXT']);

function rootId(mapping) {
  if (mappingNode(mapping, 'root')) return 'root';
  return Object.keys(mapping).find((id) => isObject(mapping[id]) && mapping[id].parent == null) ?? null;
}

function lastChildPath(mapping) {
  const path = [];
  const seen = new Set();
  for (let id = rootId(mapping); mappingNode(mapping, id) && !seen.has(id);) {
    seen.add(id);
    path.push(mapping[id]);
    const children = Array.isArray(mapping[id].children) ? mapping[id].children : [];
    id = children[children.length - 1];
  }
  return path;
}

function selectedPath(conversation) {
  const mapping = isObject(conversation.mapping) ? conversation.mapping : {};
  return mappingNode(mapping, conversation.current_node)
    ? mappingPathTo(mapping, conversation.current_node)
    : lastChildPath(mapping);
}

function fragmentsOf(message) {
  return Array.isArray(message.fragments) ? message.fragments.filter(isObject) : [];
}

function messageRole(message) {
  const role = isObject(message.author) ? message.author.role : null;
  if (role === 'user' || role === 'assistant') return role;
  const types = fragmentsOf(message).map((fragment) => fragment.type);
  if (types.includes('REQUEST')) return 'user';
  return ['RESPONSE', 'TEXT', 'THINK'].some((type) => types.includes(type)) ? 'assistant' : null;
}

function messageText(message) {
  const fragments = fragmentsOf(message);
  if (fragments.length === 0) return contentText(message.content);
  return fragments
    .filter((fragment) => SHOWN_FRAGMENTS.has(fragment.type) && typeof fragment.content === 'string')
    .map((fragment) => fragment.content)
    .join('\n\n');
}

module.exports = function flattenDeepSeekConversation(conversation) {
  if (!isObject(conversation)) throw new TypeError('conversation must be an object');
  const fallback = exportTime(conversation.inserted_at) || new Date().toISOString();
  return joinTurns(selectedPath(conversation).flatMap((node) => {
    const message = node.message;
    const role = isObject(message) ? messageRole(message) : null;
    return role ? [{ role, text: messageText(message), timestamp: exportTime(message.inserted_at) || fallback }] : [];
  }));
};
