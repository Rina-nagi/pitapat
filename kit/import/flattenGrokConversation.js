const exportTime = require('./exportTime');
const isObject = require('./isObject');
const joinTurns = require('./joinTurns');

const USER_SENDERS = new Set(['human', 'user']);
const ASSISTANT_SENDERS = new Set(['assistant', 'grok', 'model', 'bot']);

function timeOf(response) {
  const time = Date.parse(exportTime(response.create_time) ?? '');
  return Number.isNaN(time) ? -Infinity : time;
}

function childrenByParent(responses) {
  const children = new Map();
  for (const response of responses) {
    const list = children.get(response.parent_response_id) ?? [];
    list.push(response);
    children.set(response.parent_response_id, list);
  }
  return children;
}

function latestLeaf(responses, children) {
  const leaves = responses.filter((response) => !children.has(response._id));
  return (leaves.length > 0 ? leaves : responses)
    .reduce((latest, response) => (timeOf(response) > timeOf(latest) ? response : latest));
}

function selectedPath(conversation, responses) {
  const byId = new Map(responses.filter((response) => typeof response._id === 'string')
    .map((response) => [response._id, response]));
  const children = childrenByParent(responses);
  const branched = [...children].some(([parent, list]) => byId.has(parent) && list.length > 1);
  if (!branched || responses.length === 0) return [...responses].sort((left, right) => timeOf(left) - timeOf(right));
  const path = [];
  const seen = new Set();
  let current = byId.get(conversation.leaf_response_id) ?? latestLeaf(responses, children);
  while (current && !seen.has(current)) {
    seen.add(current);
    path.push(current);
    current = byId.get(current.parent_response_id);
  }
  return path.reverse();
}

function senderRole(sender) {
  const name = typeof sender === 'string' ? sender.toLowerCase() : '';
  if (USER_SENDERS.has(name)) return 'user';
  return ASSISTANT_SENDERS.has(name) ? 'assistant' : null;
}

module.exports = function flattenGrokConversation(item) {
  if (!isObject(item)) throw new TypeError('conversation must be an object');
  const conversation = isObject(item.conversation) ? item.conversation : {};
  const responses = (Array.isArray(item.responses) ? item.responses : [])
    .map((entry) => (isObject(entry) && isObject(entry.response) ? entry.response : entry))
    .filter(isObject);
  const fallback = exportTime(conversation.create_time) || new Date().toISOString();
  return joinTurns(selectedPath(conversation, responses).flatMap((response) => {
    const role = senderRole(response.sender);
    const text = typeof response.message === 'string' ? response.message : '';
    return role ? [{ role, text, timestamp: exportTime(response.create_time) || fallback }] : [];
  }));
};
