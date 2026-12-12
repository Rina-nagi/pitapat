const isObject = require('./isObject');
const joinTurns = require('./joinTurns');
const mappingNode = require('./mappingNode');
const mappingPathTo = require('./mappingPathTo');
const unixSecondsTime = require('./unixSecondsTime');

const SHOWN_CONTENT = new Set(['text', 'multimodal_text']);

function latestLeaf(mapping) {
  const parents = new Set(Object.values(mapping).filter(isObject).map((node) => node.parent));
  let chosen = null;
  let latest = -Infinity;
  for (const [id, node] of Object.entries(mapping)) {
    if (!isObject(node) || parents.has(id)) continue;
    const time = Number.isFinite(node.message?.create_time) ? node.message.create_time : -Infinity;
    if (time >= latest) {
      latest = time;
      chosen = id;
    }
  }
  return chosen;
}

function selectedPath(conversation) {
  const mapping = isObject(conversation.mapping) ? conversation.mapping : {};
  return mappingPathTo(mapping, mappingNode(mapping, conversation.current_node) ? conversation.current_node : latestLeaf(mapping));
}

function partText(part) {
  if (typeof part === 'string') return part;
  if (!isObject(part)) return '';
  if (typeof part.text === 'string') return part.text;
  return part.content_type === 'image_asset_pointer' ? '[image not included in export]' : '';
}

function shownTurn(message) {
  if (!isObject(message)) return null;
  const role = isObject(message.author) ? message.author.role : null;
  if (role !== 'user' && role !== 'assistant') return null;
  if (message.weight === 0 || message.channel === 'commentary') return null;
  if (isObject(message.metadata) && message.metadata.is_visually_hidden_from_conversation) return null;
  if (typeof message.recipient === 'string' && message.recipient !== 'all') return null;
  const { content } = message;
  if (!isObject(content) || !SHOWN_CONTENT.has(content.content_type) || !Array.isArray(content.parts)) return null;
  return { role, text: content.parts.map(partText).filter((text) => text.length > 0).join('\n\n') };
}

module.exports = function flattenChatGptConversation(conversation) {
  if (!isObject(conversation)) throw new TypeError('conversation must be an object');
  const fallback = unixSecondsTime(conversation.create_time) || new Date().toISOString();
  return joinTurns(selectedPath(conversation).flatMap((node) => {
    const turn = shownTurn(node.message);
    return turn ? [{ ...turn, timestamp: unixSecondsTime(node.message.create_time) || fallback }] : [];
  }));
};
